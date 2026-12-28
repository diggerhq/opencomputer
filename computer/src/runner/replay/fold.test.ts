// The thread fold (contracts/slack/thread-fold.ts) against the recorded
// fixtures (design 029, S4, renderer B): a fixture's journal events and live
// deltas, its clock and the recorded outcomes of its calls go in; the calls
// the fold asks for must be the fixture's calls, each at its time.
//
// No Session, no Slack client, no timers: the fold is driven here by a loop
// that holds the clock, as a writer on the platform would hold it. Beside the
// journal it is given the two records the journal lacks for these fixtures
// (replay.test.ts, FACTS): where a model call began to answer, where
// reasoning began; and the harness's word for a failed turn.
//
// FOLDED names the fixtures that are equal today; the others wait for the
// part of the fold that shows them (thread-fold.ts says which).

import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { barCall } from '../../../contracts/slack/context-bar.js';
import { fileCalls } from '../../../contracts/slack/file-calls.js';
import { began, read, reader } from '../../../contracts/slack/journal-records.js';
import { messageCall, statusCall } from '../../../contracts/slack/slack-call.js';
import { type Call as FoldCall, fold, type FoldInput, type Heard, step } from '../../../contracts/slack/thread-fold.js';
import type { Block } from '../../../contracts/slack/message-writer.js';
import { toSlack } from '../post-card.js';
import type { Entry, Fixture } from './record.js';

const DIR = path.join(import.meta.dirname, 'fixtures');
const READS = new Set(['conversations.info', 'users.info', 'auth.test']);
const FOLDED = new Set((process.env.FOLDED ?? 'append-refused,approval,background-agent,card,channel,compaction,file,interrupted,multi-block,normal,paywall,question,requests,rotation,silent,steer-taken,stream-refused-once,stream-unavailable,subagent-tools,tool-across-request,tool-only,unaddressed-spoken').split(','));
/** The session the fixtures were recorded in (api/testing.ts). */
const CWD = '/tmp/calvin-golden/work';
/** Where the fixtures' session is in Slack: a thread, or a code channel. */
const place = (fx: Fixture) => (fx.kind === 'channel' ? { channel: 'C2' } : { channel: 'C1', threadTs: '1.0' });
const LATENCY_MS = 40;

type Call = { at: number; method: string; args: unknown };
/** As replay.test.ts: the calls that write, with ids numbered in the order they first appear among them. */
function numbered(calls: Call[]): Call[] {
  const seen = new Map<string, string>();
  const count = new Map<string, number>();
  return JSON.parse(
    JSON.stringify(calls).replace(/\b([a-z]+)#\d+\b/g, (id, kind: string) => {
      if (!seen.has(id)) seen.set(id, `${kind}#${count.set(kind, (count.get(kind) ?? 0) + 1).get(kind)}`);
      return seen.get(id)!;
    }),
  );
}
const writes = (entries: Entry[]) => numbered(entries.flatMap((e) => ('out' in e && e.out === 'call' && !READS.has(e.method) ? [{ at: e.at, method: e.method, args: e.args }] : [])));

type In = FoldInput extends infer I ? (I extends { at: number } ? Omit<I, 'at'> : never) : never;

function run(fx: Fixture): Call[] {
  // What Slack answered to the nth call of a method, and after how long.
  const answers = new Map<string, { ms: number; error?: string }[]>();
  for (const e of fx.entries) {
    if (!('out' in e) || e.out !== 'call' || READS.has(e.method)) continue;
    const r = fx.entries.find((x) => 'out' in x && x.out === 'result' && x.n === e.n) as Extract<Entry, { out: 'result' }> | undefined;
    const list = answers.get(e.method) ?? [];
    answers.set(e.method, list);
    list.push({ ms: (r?.at ?? e.at) - e.at, ...(r && !r.ok ? { error: r.error } : {}) });
  }
  const nth = new Map<string, number>();
  // The folder's branch is the machine's to know: the journal does not carry it.
  const f = fold({ session: { cwd: CWD, key: 'C1-1.0', mode: 'default', ...(fx.kind === 'channel' ? { channel: true, branch: 'main' } : {}) } });
  const r = reader();
  const made: Call[] = [];
  let seq = 0;
  let ts = 0;
  let files = 0;
  /** Outcomes on their way, and the one wake the fold asked for. */
  const landing: { at: number; seq: number; call: FoldCall; method: string; error?: string }[] = [];
  let wake: { due: number; at: number; seq: number } | undefined;

  /** `timed`: inside a timer or an answer, where a wake for now comes a millisecond later (Node's timers, which the fixtures were recorded on). */
  const give = (at: number, input: In, timed: boolean) => {
    const out = step(f, { ...input, at } as FoldInput);
    for (const c of out.calls) {
      const person = c.person ?? 'U1';
      const { method, args } = c.to === 'channel' ? barCall(place(fx).channel, c.bar) : c.to === 'file' ? fileCalls(c.file, place(fx), c.op === 'share' ? c.slack : '')[c.op === 'upload' ? 0 : 1] : c.to === 'session' ? statusCall({ ...place(fx), title: 'golden', userId: person }, c.status) : messageCall({ ...place(fx), recipientUserId: person, recipientTeamId: 'T1' }, c.intent, c.status);
      made.push({ at, method, args });
      const k = (nth.get(method) ?? 0) + 1;
      nth.set(method, k);
      const a = answers.get(method)?.[k - 1];
      landing.push({ at: at + (a?.ms ?? LATENCY_MS), seq: ++seq, call: c, method, ...(a?.error ? { error: a.error } : {}) });
    }
    if (out.wake === undefined) wake = undefined;
    else if (out.wake !== wake?.due) wake = { due: out.wake, at: out.wake > at ? out.wake : timed ? at + 1 : at, seq: ++seq };
  };
  /** Everything due by `until`, in the order timers fire. */
  const pass = (until: number) => {
    for (;;) {
      const l = landing.reduce<(typeof landing)[number] | undefined>((m, x) => (!m || x.at < m.at || (x.at === m.at && x.seq < m.seq) ? x : m), undefined);
      const first = wake && (!l || wake.at < l.at || (wake.at === l.at && wake.seq < l.seq)) ? 'wake' : l ? 'landing' : undefined;
      if (first === 'wake' && wake!.at <= until) {
        const at = wake!.at;
        wake = undefined;
        give(at, { type: 'wake' }, true);
      } else if (first === 'landing' && l!.at <= until) {
        landing.splice(landing.indexOf(l!), 1);
        if (l!.error) give(l!.at, { type: 'failed', call: l!.call.n, code: l!.error, message: `An API error occurred: ${l!.error}` }, true);
        else give(l!.at, { type: 'done', call: l!.call.n, ...(/^chat\.(postMessage|startStream)$/.test(l!.method) ? { ts: `1.${++ts}` } : {}), ...(l!.method === 'files.getUploadURLExternal' ? { file: `F${++files}` } : {}) }, true);
      } else if (wake && l && first === 'wake' && l.at <= until) {
        // the wake is later than `until`, the landing is not
        landing.splice(landing.indexOf(l), 1);
        give(l.at, l.error ? { type: 'failed', call: l.call.n, code: l.error, message: `An API error occurred: ${l.error}` } : { type: 'done', call: l.call.n }, true);
      } else return;
    }
  };

  const told = fx.entries.flatMap((e) => ('in' in e && e.in === 'source' && 't' in e.what && e.what.t === 'turn_ended' ? [{ at: e.at, detail: e.what.detail }] : []));
  let end = 0;
  let pressed: string | undefined;
  // A subagent as its buttons name it: the harness's task id, where the journal has its own id.
  const tasks = fx.entries.flatMap((e) => ('in' in e && e.in === 'source' && 't' in e.what && e.what.t === 'task' && e.what.state === 'started' ? [e.what.id] : []));
  const agents = new Map<string, string>();
  for (const e of fx.entries) {
    end = Math.max(end, e.at);
    if (!('in' in e)) continue;
    pass(e.at);
    if (e.in === 'source') {
      const s = e.what;
      if ('act' in s && s.act === 'press') pressed = s.user;
      // A card the agent posted: the journal has no event for it yet.
      if ('act' in s && s.act === 'card') give(e.at, { type: 'record', record: { t: 'card', ...(toSlack(s.spec as Parameters<typeof toSlack>[0]) as { text: string; blocks: Block[] }) } }, false);
      if (!('t' in s)) continue;
      if (s.t === 'request' && s.phase === 'first_token') give(e.at, { type: 'record', record: s as Heard }, false);
      if (s.t === 'block' && s.phase === 'start' && s.kind === 'thinking') began(r, s.id), give(e.at, { type: 'record', record: s as Heard }, false);
      continue;
    }
    const x = e.in === 'event' ? e.event : e.delta;
    for (const input of read(r, x)) {
      if (input.type === 'record' && input.record.t === 'turn_ended' && input.record.reason === 'error') {
        const near = [...told].sort((a, b) => Math.abs(a.at - e.at) - Math.abs(b.at - e.at))[0];
        if (near) input.record.detail = near.detail;
      }
      // Who answered, as Slack names them: the journal has the account's name.
      if (input.type === 'record' && input.record.t === 'ask_closed' && pressed) input.record.by = `name-${pressed}`;
      if (input.type === 'record' && input.record.t === 'task') {
        if (input.record.state === 'started') agents.set(input.record.id, tasks[agents.size] ?? input.record.id);
        input.record.id = agents.get(input.record.id) ?? input.record.id;
      }
      give(e.at, input, input.type === 'message');
    }
  }
  pass(end + 1000);
  expect(JSON.parse(JSON.stringify(f)), 'the fold is plain data').toEqual(f);
  return numbered(JSON.parse(JSON.stringify(made).replace(/\b(run|think)-(\d+)\b/g, '$1#$2').replace(/"a:p(\d+):/g, '"a:id#$1:')));
}

const line = (c?: Call) => (c ? `${c.at} ${c.method} ${JSON.stringify(c.args)}` : '(none)');
function parted(a: string, b: string) {
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  const from = Math.max(0, i - 60);
  return `  want ${a.slice(0, 30)} … ${a.slice(from, i + 200)}\n  got  ${b.slice(0, 30)} … ${b.slice(from, i + 200)}`;
}

describe('Slack, folded from what the machine reported', () => {
  for (const file of readdirSync(DIR).filter((f) => f.endsWith('.json')).sort()) {
    const name = file.replace('.json', '');
    const fx: Fixture = JSON.parse(readFileSync(path.join(DIR, file), 'utf8'));
    if (process.env.REPORT) {
      it(name, () => {
        const want = writes(fx.entries);
        let body: string;
        try {
          const got = run(fx);
          const i = want.findIndex((c, k) => JSON.stringify(c) !== JSON.stringify(got[k]));
          const at = i < 0 && got.length > want.length ? want.length : i;
          body = at < 0 ? 'equal' : `differs at call ${at + 1} of ${want.length} (got ${got.length})\n${parted(line(want[at]), line(got[at]))}`;
        } catch (e) {
          body = `threw ${(e as Error).stack}`;
        }
        writeFileSync(process.env.REPORT!, `${name}: ${body}\n`, { flag: 'a' });
      });
    } else if (FOLDED.has(name)) it(name, () => expect(run(fx)).toEqual(writes(fx.entries)));
    else it.todo(name);
  }
});
