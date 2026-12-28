// A cohort of a replay: the same scripted messages, one after another, each
// sent when the turn before it has closed (selfhost/replay/README.md).
//
//   GATEWAY=<the platform's address> node run.mjs <rows-dir> <cohort> [turns=21]
//
// It makes three runs of the cohort at once, labels 1 to 3, taking turns: turn
// i of run 1, of run 2, of run 3, then turn i+1. So whatever drifts over the
// minutes of a cohort (the rows file growing, runners left behind, the
// machine) falls on the three alike, and the two extra runs are a fair A/A
// for the one judged. A run keeps its own thread where the cohort has one.
//
// Writes each run's rows to `<rows-dir>/<cohort>-<label>.ndjson` and appends
// `{ cohort, label, file, since, until, turns }` per run to
// `<rows-dir>/runs.ndjson`: what slack_gate.py reads (`NAME=file@since/until`,
// `--aa NAME=file@since/until` for the other two). `turns` is how many it sent
// and saw close; a table with fewer is a turn nobody answered.
//
// Invariants: it reads the product only through what the stand-in wrote, new
// bytes only (a turn has closed when the runner's `turn.closed` row for it is
// there, found from the message by the gateway's `ack.done`); it sends nothing but Slack events; turns never overlap. A turn that
// does not close in three minutes, or a message the gateway refuses, ends the
// run with an error and nothing is written: the cohort is run again. A row
// belongs to the run whose turn was the last sent a second or more before it
// (a turn is sent two seconds after the one before closed). `cold` stops and
// starts the host service around each message, so it needs sudo and
// SP_POOL_SIZE=0.

import { execFileSync } from "node:child_process";
import { appendFileSync, closeSync, existsSync, openSync, readSync, statSync, writeFileSync } from "node:fs";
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
  // A turn that uploads: judged on its other moments. The shadow uploads nothing, so the file's own moment is not compared.
  file: { text: file(5_000_000) },
};

const [dir, name, count = "21"] = process.argv.slice(2);
const cohort = COHORTS[name];
if (!dir || !cohort) (console.error(`usage: run.mjs <rows-dir> <${Object.keys(COHORTS).join("|")}> [turns=21]`), process.exit(2));
const LABELS = ["1", "2", "3"];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const events = path.join(dir, "calvin_events.ndjson");
const ms = (occurred) => Date.parse(`${occurred.replace(" ", "T")}Z`);
const stamp = (at) => new Date(at).toISOString().slice(0, 19).replace("T", " ");
const host = (verb) => execFileSync("sudo", ["systemctl", verb, "slack-presence-host"]);

/** The rows written since this cohort began, read as they come: only the bytes after the last read. */
const seen = [];
let offset = existsSync(events) ? statSync(events).size : 0;
let rest = Buffer.alloc(0);
function read() {
  const size = existsSync(events) ? statSync(events).size : 0;
  if (size <= offset) return;
  const bytes = Buffer.alloc(size - offset);
  const fd = openSync(events, "r");
  try { readSync(fd, bytes, 0, bytes.length, offset); } finally { closeSync(fd); }
  offset = size;
  const all = Buffer.concat([rest, bytes]);
  const end = all.lastIndexOf(10) + 1;
  rest = all.subarray(end);
  for (const line of all.subarray(0, end).toString("utf8").split("\n")) {
    if (!line) continue;
    const row = JSON.parse(line);
    if (!row.occurred_at) throw new Error(`a row without occurred_at: ${line.slice(0, 200)}`);
    const data = row.event_name === "ack.done" || row.event_name === "turn.started" ? JSON.parse(row.data || "{}") : {};
    seen.push({ at: ms(row.occurred_at), event: row.event_name, turn: row.turn_id, sent: data.slack_sent_at, id: row.dispatch_id || data.public_turn_id, key: row.session_key, rename: row.event_name === "surface.call" && row.data.includes('"agents.sessions.rename"'), line });
  }
}
/** How far the turn of the message sent at `at` has come, by the product's own rows: the gateway's `ack.done` names
 *  the message by Slack's time and gives the turn's public id, the runner's `turn.started` carries that id, and its
 *  `turn.closed` ends it. Other turns run on the machine (a new thread starts one in the person's own session). */
function stage(at) {
  read();
  const ack = seen.find((r) => r.event === "ack.done" && Math.abs(r.sent - at) <= 1); // the gateway reads the time back from Slack's `ts`, a float
  if (!ack) return "no ack.done for it";
  const started = seen.find((r) => r.event === "turn.started" && r.id === ack.id);
  if (!started) return `no turn.started for ${ack.id}`;
  return seen.some((r) => r.event === "turn.closed" && r.turn === started.turn) ? "closed" : `no turn.closed for ${started.turn}`;
}

/** The runner's `turn.started` of the message sent at `at`. */
function startOf(at) {
  const ack = seen.find((r) => r.event === "ack.done" && Math.abs(r.sent - at) <= 1);
  return ack && seen.find((r) => r.event === "turn.started" && r.id === ack.id);
}
const turnOf = (at) => startOf(at)?.turn;

/** Every message sent, in order: which run it belongs to and when. */
const sent = [];
/** Send one message and wait until its turn has closed. */
async function turn(label, text, thread, limit = 180_000) {
  if (cohort.cold) host("stop");
  const m = await send(text, thread);
  sent.push({ label, at: m.at });
  if (m.status !== 200) throw new Error(`the gateway answered ${m.status}`);
  if (cohort.cold) (await sleep(2000), host("start"));
  for (const end = Date.now() + limit; Date.now() < end; await sleep(250)) if (stage(m.at) === "closed") return (m.ms = Date.now() - m.at, await sleep(2000), m); // the pause: the writer's last call
  throw new Error(`run ${label}: the turn sent at ${m.at} did not close in ${limit / 1000} s: ${stage(m.at)}, ${seen.length} rows read`);
}

const threads = {};
// A thread's first message finds a new runner; it is before the window, so such a cohort is warm turns only.
// A new thread's session renames itself in Slack about half a minute after its first turn began: inside a measured turn
// that is a call more than another run made, so the window opens after it.
if (!cohort.each) {
  const opened = [];
  for (const label of LABELS) {
    const m = await turn(label, "say 5 words over 0s");
    threads[label] = m.thread;
    opened.push(startOf(m.at).key);
  }
  const named = () => (read(), opened.every((key) => seen.some((r) => r.rename && r.key === key)));
  for (const end = Date.now() + 90_000; !named(); await sleep(250)) if (Date.now() > end) throw new Error("a thread opened for the run was not renamed in 90 s");
}
const since = Date.now();
for (let i = 0; i < Number(count); i++) {
  for (const label of LABELS) {
    const m = await turn(label, cohort.text, threads[label]);
    console.log(JSON.stringify({ cohort: name, label, i, ms: m.ms }));
  }
}
const until = Date.now() + 2000;
await sleep(5000); // the last rows on their way through the collector
read();

// A run's rows are those from a second before one of its messages was sent (the gateway's clock and this one's may
// differ by less than that) until a second before the next message, whoever's it is. Every run is checked before a
// byte is written: a cohort with one short run leaves no file and no line in runs.ndjson.
const runs = LABELS.map((label) => {
  const mine = seen.filter((r) => sent.findLast((m) => m.at - 1000 <= r.at)?.label === label);
  // Its own turns only: a new thread also starts a small turn in the person's own session, which is nobody's message.
  const turns = new Set(sent.filter((m) => m.label === label && m.at >= since).map((m) => turnOf(m.at)));
  const closes = mine.filter((r) => r.event === "turn.closed" && turns.has(r.turn)).length;
  if (closes !== Number(count)) throw new Error(`run ${label}: ${closes} turns closed in its rows, ${count} sent`);
  const file = path.join(dir, `${name}-${label}.ndjson`);
  return { mine, run: { cohort: name, label, file, since: stamp(since - 1000), until: stamp(until), turns: closes } };
});
for (const { mine, run } of runs) writeFileSync(run.file, mine.map((r) => r.line).join("\n") + "\n");
for (const { run } of runs) {
  appendFileSync(path.join(dir, "runs.ndjson"), JSON.stringify(run) + "\n");
  console.log(JSON.stringify(run));
}
