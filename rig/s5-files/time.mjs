// node time.mjs <worker url> [rounds] [held | beside | ahead]   with RIG_KEY in the environment. Node 20 or later, no packages.
import https from "node:https";
import http from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { randomUUID } from "node:crypto";

const [base, rounds = "60", set = "held"] = process.argv.slice(2);
const key = process.env.RIG_KEY;
if (!base || !key || !["held", "beside", "ahead"].includes(set)) throw new Error("usage: RIG_KEY=… node time.mjs <worker url> [rounds] [held | beside | ahead]");
const SOURCE = "https://noaa-ghcn-pds.s3.amazonaws.com/ghcnd-stations.txt";
const REGIONS = set === "held" ? ["enam", "weur"] : ["weur", "wnam"];
const SIZES = [50_000, 1_000_000, 8_000_000];
const auth = { authorization: `Bearer ${key}` };
const kept = new https.Agent({ keepAlive: true });

/** One request to its last byte. `agent: false` opens a connection of its own, as a runner's first fetch does. */
function get(url, { headers = {}, method = "GET", agent = false } = {}) {
  return new Promise((resolve, reject) => {
    const t0 = performance.now();
    const lib = url.startsWith("https:") ? https : http;
    const req = lib.request(url, { method, headers, agent: lib === https ? agent : false }, (res) => {
      const first = performance.now() - t0;
      let bytes = 0;
      res.on("data", (b) => (bytes += b.length));
      res.on("error", reject);
      res.on("end", () => resolve({ status: res.statusCode, held: res.headers["x-held"], first, total: performance.now() - t0, bytes }));
    });
    req.setTimeout(30_000, () => req.destroy(new Error("30 s")));
    req.on("error", reject);
    req.end();
  });
}

// `wait`: from accept to the runner's GET. 243 and 344 ms are production's p5 and p50.
const HELD = {
  direct: {},
  "platform, not started early": { region: true },
  "platform, asked after 243 ms": { region: true, wait: 243 },
  "platform, asked after 344 ms": { region: true, wait: 344 },
  "platform, bytes waiting": { region: true, wait: 1000 },
  "platform, bytes waiting, connection open": { region: true, wait: 1000, agent: kept },
};
// The download runs in an object beside the hosts, started by the actor: one made for this file, or one already awake.
const BESIDE = {
  direct: {},
  "beside, new, asked after 243 ms": { region: true, wait: 243, via: "new" },
  "beside, new, asked after 344 ms": { region: true, wait: 344, via: "new" },
  "beside, awake, asked after 243 ms": { region: true, wait: 243, via: "awake" },
  "beside, awake, asked after 344 ms": { region: true, wait: 344, via: "awake" },
};
// The runner is told of the file ahead of its message and asks at once, `ahead` ms after accept. What is counted is what the
// message then waits for the file: from when the runner has the message (243 and 344 ms, as above) to the last byte; 0 when it is there.
const AHEAD = {
  direct: {},
  "beside, new, told after 100 ms": { region: true, ahead: 100, via: "new" },
  "beside, new, told after 150 ms": { region: true, ahead: 150, via: "new" },
  "beside, awake, told after 100 ms": { region: true, ahead: 100, via: "awake" },
  "beside, awake, told after 150 ms": { region: true, ahead: 150, via: "awake" },
};
const MODES = { held: HELD, beside: BESIDE, ahead: AHEAD }[set];

async function once(m, region, bytes) {
  if (!m.region) return get(SOURCE, { headers: { range: `bytes=0-${bytes - 1}` } });
  const q = `region=${region}&bytes=${bytes}&id=${randomUUID()}${m.via ? `&via=${m.via}` : ""}`;
  if (m.ahead !== undefined) return ahead(q, m);
  if (m.wait !== undefined) {
    const a = await get(`${base}/accept?${q}`, { method: "POST", headers: auth, agent: kept });
    if (a.status !== 204) throw new Error(`accept answered ${a.status}`);
    // `beside`: counted from the actor's accept, so the answer's way back (half the call) is part of the wait. In `held` it is
    // not, as in the runs already made: those rows have that much more of a head start (about 45 ms from Europe).
    await sleep(m.via ? Math.max(0, m.wait - a.total / 2) : m.wait);
  }
  return get(`${base}/file?${q}`, { headers: auth, agent: m.agent });
}

async function ahead(q, m) {
  const a = await get(`${base}/accept?${q}`, { method: "POST", headers: auth, agent: kept });
  if (a.status !== 204) throw new Error(`accept answered ${a.status}`);
  const answered = performance.now();
  await sleep(Math.max(0, m.ahead - a.total / 2));
  const asked = a.total / 2 + performance.now() - answered; // since accept
  const r = await get(`${base}/file?${q}`, { headers: auth });
  return { ...r, waits: [243, 344].map((has) => Math.max(0, asked + r.total - has)) };
}

const rows = new Map();
let failed = 0;
for (const region of REGIONS) {
  const r = await fetch(`${base}/where?region=${region}`, { headers: auth });
  if (!r.ok) throw new Error(`where answered ${r.status}`);
  console.log(region, JSON.stringify(await r.json()));
}
// Cells take turns, so a slow minute falls on all of them; the first round only warms and is not counted.
for (let i = 0; i <= Number(rounds); i++) {
  await Promise.all(
    REGIONS.map(async (region, n) => {
      for (const bytes of SIZES)
        for (const [name, m] of Object.entries(MODES)) {
          if (!m.region && n) continue;
          const k = [m.region ? region : "-", bytes, name].join("\t");
          try {
            const r = await once(m, region, bytes);
            if (r.bytes !== bytes) throw new Error(`${r.status}, ${r.bytes} bytes`);
            const add = (key, row) => i && rows.set(key, [...(rows.get(key) ?? []), row]);
            if (r.waits) [243, 344].forEach((has, j) => add(`${k}, message after ${has} ms`, { ...r, total: r.waits[j] }));
            else add(k, r);
          } catch (e) {
            failed++;
            console.error(k, e.message);
          }
        }
    }),
  );
}
const at = (v, p) => Math.round(v.sort((a, b) => a - b)[Math.min(v.length - 1, Math.floor(p * v.length))]);
console.log("actor\tbytes\tway\tn\tp50\tp95\tfirst byte p50\theld");
for (const [k, v] of [...rows].sort(([a], [b]) => a.localeCompare(b))) {
  const held = {};
  for (const r of v) if (r.held) held[r.held] = (held[r.held] ?? 0) + 1;
  console.log([k, v.length, at(v.map((r) => r.total), 0.5), at(v.map((r) => r.total), 0.95), at(v.map((r) => r.first), 0.5), JSON.stringify(held)].join("\t"));
}
console.log(`failed ${failed}`);
kept.destroy();
