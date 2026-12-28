// The two outside services a replay stands in for, on one clock and one port
// (selfhost/replay/README.md). Test tooling: nothing of the product is copied
// here, it only answers what the product asks.
//
//   node standin.mjs <port> <dir>
//
// - Slack's Web API under /slack: `POST /slack/<method>` (the address the host
//   and the gateway take as SP_SLACK_API_URL) is answered `ok` with what the
//   caller reads from that method, at once (a delay here would slow the
//   runner's calls alone: the shadow writer sends nothing). A file's bytes go to
//   `/upload/<id>`. Every call is a line of `<dir>/slack.ndjson`:
//   `{ at, method, channel, thread_ts, ts, chars, bytes }` (how long the text was, no text, no token).
// - Tinybird's Events API under /tinybird: `POST /tinybird/v0/events?name=<datasource>`
//   (TINYBIRD_API_URL for the gateway and for the collector) appends the
//   body's rows to `<dir>/<datasource>.ndjson`, which the pipes read
//   (computer/telemetry/tinybird/scripts/slack_gate.py).
//
// Invariants: plain Node, no dependency. Each row is appended whole before
// the call is answered. It holds no state a second run would see but its
// counter for message times.

import { appendFileSync, mkdirSync } from "node:fs";
import http from "node:http";
import path from "node:path";

const [port, dir] = process.argv.slice(2);
if (!Number(port) || !dir) {
  console.error("usage: standin.mjs <port> <dir>");
  process.exit(2);
}
mkdirSync(dir, { recursive: true });

let n = 0;
const ts = () => `${Math.floor(Date.now() / 1000)}.${String(++n).padStart(6, "0")}`;
const self = (req) => `http://${req.headers.host}`;

/** What a caller reads from a method's answer, beside `ok`. */
function answer(method, body, req) {
  const user = { id: body.user ?? "U1", team_id: "T1", name: "person", real_name: "A Person", is_bot: false, is_restricted: false, is_ultra_restricted: false, deleted: false, tz: "UTC", profile: { display_name: "person", real_name: "A Person" } };
  const channel = { id: body.channel ?? "C1", name: "replay", is_channel: true, is_private: false, is_member: true, is_im: false, is_ext_shared: false, is_shared: false };
  switch (method) {
    case "oauth.v2.access": return { access_token: "xoxb-standin", token_type: "bot", scope: "app_mentions:read,chat:write,channels:history,channels:read,users:read,reactions:write,im:history,im:write,files:read,files:write,groups:history", bot_user_id: "UBOT", app_id: "A1", team: { id: "T1", name: "standin" }, authed_user: { id: "U1" }, is_enterprise_install: false };
    case "auth.test": return { url: "https://standin.slack.com/", team: "standin", user: "bot", team_id: "T1", user_id: "UBOT", bot_id: "B1", is_enterprise_install: false };
    case "users.info": return { user };
    case "conversations.info": return { channel };
    case "conversations.open": return { channel: { id: "D1" } };
    case "conversations.replies": case "conversations.history": return { messages: [], has_more: false };
    case "conversations.members": return { members: ["U1", "UBOT"] };
    case "chat.postMessage": case "chat.postEphemeral": { const at = ts(); return { channel: body.channel, ts: at, message: { ts: at } }; }
    case "chat.startStream": return { channel: body.channel, ts: ts() };
    case "chat.update": case "chat.appendStream": case "chat.stopStream": return { channel: body.channel, ts: body.ts };
    case "chat.getPermalink": return { permalink: "https://standin.slack.com/archives/C1/p1" };
    case "files.getUploadURLExternal": { const id = `F${++n}`; return { upload_url: `${self(req)}/upload/${id}`, file_id: id }; }
    case "files.completeUploadExternal": return { files: (typeof body.files === "string" ? JSON.parse(body.files) : body.files ?? []).map((f) => ({ id: f.id, title: f.title })) };
    default: return {};
  }
}

const read = (req) => new Promise((resolve) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c)).on("end", () => resolve(Buffer.concat(chunks)));
});

/** The characters of text a call carries: its `markdown_text` chunks (a form sends `chunks` as JSON) or its own `markdown_text`. */
function chars(body) {
  let chunks = body.chunks;
  if (typeof chunks === "string") try { chunks = JSON.parse(chunks); } catch { chunks = undefined; }
  if (Array.isArray(chunks)) return chunks.reduce((n, c) => n + (c?.type === "markdown_text" && typeof c.text === "string" ? c.text.length : 0), 0);
  return typeof body.markdown_text === "string" ? body.markdown_text.length : undefined;
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://standin");
  const raw = await read(req);
  const json = (code, v) => res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(v));
  if (url.pathname.startsWith("/slack/")) {
    const method = url.pathname.slice("/slack/".length);
    let body = {};
    const text = raw.toString("utf8");
    try { body = JSON.parse(text); } catch { body = Object.fromEntries(new URLSearchParams(text)); }
    appendFileSync(path.join(dir, "slack.ndjson"), JSON.stringify({ at: Date.now(), method, channel: body.channel, thread_ts: body.thread_ts, ts: body.ts, chars: chars(body) }) + "\n");
    return json(200, { ok: true, ...answer(method, body, req) });
  }
  if (url.pathname.startsWith("/upload/")) {
    appendFileSync(path.join(dir, "slack.ndjson"), JSON.stringify({ at: Date.now(), method: "upload", bytes: raw.length }) + "\n");
    return res.writeHead(200, { "content-type": "text/plain" }).end(`OK - ${raw.length}`);
  }
  if (url.pathname === "/tinybird/v0/events" && req.method === "POST") {
    const name = url.searchParams.get("name") ?? "";
    if (!/^[a-z_]+$/.test(name)) return json(400, { error: "name" });
    const rows = raw.toString("utf8").split("\n").filter((l) => l.trim());
    if (rows.length) appendFileSync(path.join(dir, `${name}.ndjson`), rows.join("\n") + "\n");
    return json(202, { successful_rows: rows.length, quarantined_rows: 0 });
  }
  if (url.pathname === "/healthz") return json(200, { ok: true });
  json(404, { error: "not found" });
}).listen(Number(port), "0.0.0.0", () => console.log(`stand-in on :${port}, rows in ${dir}`));
