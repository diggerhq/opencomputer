// A cohort of a replay: the same scripted messages, one after another, each
// sent when the turn before it has closed (selfhost/replay/README.md).
//
//   node run.mjs <rows-dir> <cohort> [turns=21] [label=1]
//
// Appends `{ cohort, label, since, until, turns }` to `<rows-dir>/runs.ndjson`:
// the window slack_gate.py reads this run in (`NAME=calvin_events.ndjson@since/until`).
// Three runs of a cohort with different labels: the one judged, and the two
// extra replays its A/A rows come from.
//
// Invariants: it reads the product only through what the stand-in wrote
// (a turn has closed when the runner's `turn.closed` row for it is there); it sends
// nothing but Slack events. `cold` stops and starts the host service around
// each message, so it needs sudo and SP_POOL_SIZE=0.

import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { send } from "./send.mjs";

const file = (bytes) => `call Bash {"command":"head -c ${bytes} /dev/urandom > /tmp/replay.bin"} then call send_file {"path":"/tmp/replay.bin"} then say 20 words over 1s`;
const card = { root: "c", elements: { c: { type: "Card", props: { title: "Replay" }, children: ["t"] }, t: { type: "Text", props: { content: "A card of the replay." }, children: [] } } };
/** What each cohort sends, and whether every message opens a thread. `cold`: no host is connected when the message arrives. */
const COHORTS = {
  warm: { text: "say 120 words over 4s" },
  new: { text: "say 120 words over 4s", each: true },
  cold: { text: "say 120 words over 4s", each: true, cold: true },
  long: { text: "say 1500 words over 30s" },
  tools: { text: 'call Bash {"command":"sleep 1; echo replay"} then say 60 words over 2s' },
  // The harness defers post_card, as it does for a person's turn: the model asks for it first.
  card: { text: `call ToolSearch {"query":"select:mcp__calvin__post_card"} then call post_card ${JSON.stringify({ spec: card })} then say 40 words over 2s` },
  "file-small": { text: file(500_000) },
  "file-mid": { text: file(5_000_000) },
  "file-large": { text: file(20_000_000) },
};

const [dir, name, count = "21", label = "1"] = process.argv.slice(2);
const cohort = COHORTS[name];
if (!dir || !cohort) (console.error(`usage: run.mjs <rows-dir> <${Object.keys(COHORTS).join("|")}> [turns=21] [label=1]`), process.exit(2));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const events = path.join(dir, "calvin_events.ndjson");
const rows = (name) => (existsSync(events) ? readFileSync(events, "utf8").split("\n").filter((l) => l.includes(`"event_name":"${name}"`)).map((l) => JSON.parse(l)) : []);
/** Whether the turn that started at or after `at` (runs are serial, so there is one) has closed, by the runner's own rows. */
function closed(at) {
  const from = new Date(at).toISOString().replace("T", " ").slice(0, 23);
  const mine = new Set(rows("turn.started").filter((r) => r.occurred_at >= from).map((r) => r.turn_id));
  return rows("turn.closed").some((r) => mine.has(r.turn_id));
}
const stamp = (ms) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");
const host = (verb) => execFileSync("sudo", ["systemctl", verb, "slack-presence-host"]);

/** Send one message and wait until its turn has closed; undefined when it did not in `limit` ms. */
async function turn(text, thread, limit = 180_000) {
  if (cohort.cold) host("stop");
  const sent = await send(text, thread);
  if (sent.status !== 200) throw new Error(`the gateway answered ${sent.status}`);
  if (cohort.cold) (await sleep(2000), host("start"));
  for (const end = Date.now() + limit; Date.now() < end; await sleep(250)) if (closed(sent.at)) return (await sleep(2000), sent); // the writer's last call
  return undefined;
}

let thread;
if (!cohort.each) {
  // The thread's first message finds a new runner; it is before the window, so the cohort is warm turns only.
  const first = await turn("say 5 words over 0s");
  if (!first) throw new Error("the opening turn did not close");
  thread = first.thread;
}
const since = Date.now();
let done = 0;
for (let i = 0; i < Number(count); i++) {
  const sent = await turn(cohort.text, thread);
  console.log(JSON.stringify({ cohort: name, label, i, closed: Boolean(sent), ms: sent ? Date.now() - sent.at : null }));
  if (sent) done++;
}
const run = { cohort: name, label, since: stamp(since - 1000), until: stamp(Date.now() + 2000), turns: done };
appendFileSync(path.join(dir, "runs.ndjson"), JSON.stringify(run) + "\n");
console.log(JSON.stringify(run));
