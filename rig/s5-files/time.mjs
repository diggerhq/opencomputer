// node time.mjs <worker url> [rounds] [held | beside | ahead | sealed] [idle seconds, sealed only]   with RIG_KEY in the environment. Node 20 or later, no packages.
import https from "node:https";
import http from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { randomUUID } from "node:crypto";

const [base, rounds = "60", set = "held", idle = "0"] = process.argv.slice(2);
const key = process.env.RIG_KEY;
if (!base || !key || !["held", "beside", "ahead", "sealed"].includes(set)) throw new Error("usage: RIG_KEY=… node time.mjs <worker url> [rounds] [held | beside | ahead | sealed] [idle seconds]");
const SOURCE = "https://noaa-ghcn-pds.s3.amazonaws.com/ghcnd-stations.txt";
const REGIONS = set === "held" ? ["enam", "weur"] : ["weur", "wnam"];
const SIZES = [50_000, 1_000_000, 8_000_000];
const auth = { authorization: `Bearer ${key}` };
/** The `p` quantile, not rounded. */
const q = (v, p) => [...v].sort((a, b) => a - b)[Math.min(v.length - 1, Math.floor(p * v.length))];
const at = (v, p) => Math.round(q(v, p));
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
if (set === "sealed") {
  await sealed();
  process.exit();
}
const MODES = { held: HELD, beside: BESIDE, ahead: AHEAD }[set];

async function once(m, region, bytes) {
  if (!m.region) return get(SOURCE, { headers: { range: `bytes=0-${bytes - 1}` } });
  const query = `region=${region}&bytes=${bytes}&id=${randomUUID()}${m.via ? `&via=${m.via}` : ""}`;
  if (m.ahead !== undefined) return ahead(query, m);
  if (m.wait !== undefined) {
    const a = await get(`${base}/accept?${query}`, { method: "POST", headers: auth, agent: kept });
    if (a.status !== 204) throw new Error(`accept answered ${a.status}`);
    // `beside`: counted from the actor's accept, so the answer's way back (half the call) is part of the wait. In `held` it is
    // not, as in the runs already made: those rows have that much more of a head start (about 45 ms from Europe).
    await sleep(m.via ? Math.max(0, m.wait - a.total / 2) : m.wait);
  }
  return get(`${base}/file?${query}`, { headers: auth, agent: m.agent });
}

async function ahead(query, m) {
  const a = await get(`${base}/accept?${query}`, { method: "POST", headers: auth, agent: kept });
  if (a.status !== 204) throw new Error(`accept answered ${a.status}`);
  const answered = performance.now();
  await sleep(Math.max(0, m.ahead - a.total / 2));
  const asked = a.total / 2 + performance.now() - answered; // since accept
  const r = await get(`${base}/file?${query}`, { headers: auth });
  return { ...r, waits: [243, 344].map((has) => Math.max(0, asked + r.total - has)) };
}

/**
 * The edge opens a seal and passes the file on. Each round takes the ways right after one another for a size, in an order that
 * turns, so they are matched. `direct, again` is `direct` a second time: how far two equal ways differ here by chance.
 * The seal is asked for before the clock starts: it comes with the message. `idle`: seconds of quiet before each way.
 */
async function sealed() {
  const ask = async (bytes, n = 1) => {
    const t0 = performance.now();
    const r = await fetch(`${base}/seal?bytes=${bytes}&n=${n}`, { method: "POST", headers: auth });
    if (!r.ok) throw new Error(`seal answered ${r.status}`);
    return { ...(await r.json()), ms: performance.now() - t0 };
  };
  const cost = { 1: [], 1001: [] };
  for (let i = 0; i < 20; i++) for (const n of [1, 1001]) cost[n].push((await ask(1000, n)).ms);
  const one = await ask(1000);
  console.log(`edge ${one.edge}; one seal ${(q(cost[1001], 0.5) - q(cost[1], 0.5)).toFixed(0)} µs, ${one.seal.length} characters`);
  const direct = (bytes) => get(SOURCE, { headers: { range: `bytes=0-${bytes - 1}` } });
  const bySeal = async (bytes) => {
    const s = await ask(bytes);
    if (Number(idle)) await sleep(Number(idle) * 1000);
    return get(`${base}/sealed`, { headers: { authorization: `Bearer ${s.key}`, "x-file-seal": s.seal } });
  };
  const ways = Object.entries({ direct, "direct, again": direct, sealed: bySeal });
  const got = new Map(SIZES.map((b) => [b, []]));
  let failed = 0;
  for (let i = 0; i <= Number(rounds); i++)
    for (const bytes of SIZES) {
      const round = {};
      for (let j = 0; j < ways.length; j++) {
        const [name, way] = ways[(i + j) % ways.length];
        try {
          const r = await way(bytes);
          if (r.bytes !== bytes) throw new Error(`${r.status}, ${r.bytes} bytes`);
          round[name] = r;
        } catch (e) {
          failed++;
          console.error(bytes, name, e.message);
        }
      }
      if (i && Object.keys(round).length === ways.length) got.get(bytes).push(round);
    }
  console.log("bytes\tway\tn\tp50\tp95\tfirst byte p50\tfirst byte p95\tover direct in its round p50\tp95");
  for (const [bytes, all] of got)
    for (const [name] of ways) {
      const v = (f) => all.map((r) => f(r[name], r.direct));
      const total = v((r) => r.total), first = v((r) => r.first), over = v((r, d) => r.total - d.total);
      console.log([bytes, name, all.length, at(total, 0.5), at(total, 0.95), at(first, 0.5), at(first, 0.95), at(over, 0.5), at(over, 0.95)].join("\t"));
    }
  console.log(`failed ${failed}`);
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
console.log("actor\tbytes\tway\tn\tp50\tp95\tfirst byte p50\theld");
for (const [k, v] of [...rows].sort(([a], [b]) => a.localeCompare(b))) {
  const held = {};
  for (const r of v) if (r.held) held[r.held] = (held[r.held] ?? 0) + 1;
  console.log([k, v.length, at(v.map((r) => r.total), 0.5), at(v.map((r) => r.total), 0.95), at(v.map((r) => r.first), 0.5), JSON.stringify(held)].join("\t"));
}
console.log(`failed ${failed}`);
kept.destroy();
