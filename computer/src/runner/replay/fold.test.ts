// The thread fold (contracts/slack/thread-fold.ts) against the recorded
// fixtures (design 029, S4, renderer B): a fixture's journal events and live
// deltas, its clock and the recorded outcomes of its calls go in; the calls
// the fold asks for must be the fixture's calls, each at its time.
//
// No Session, no Slack client, no timers: the fold is driven here by a loop
// that holds the clock, as a writer on the platform would hold it. Beside the
// journal and the live records it is given one thing: the Slack name of who
// pressed a button, which the interaction brings (design 029, S5).
//
// FOLDED names the fixtures that are equal today. `notice-command` is not
// among them and will not be: a command's answer is not the machine's to
// report (design 029); what the command changed is in the journal.

import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { barCall } from '../../../contracts/slack/context-bar.js';
import { fileCalls } from '../../../contracts/slack/file-calls.js';
import { read, reader } from '../../../contracts/slack/journal-records.js';
import { messageCall, noteCall, statusCall } from '../../../contracts/slack/slack-call.js';
import { again, type Call as FoldCall, type Fold, fold, type FoldInput, type Heard, step } from '../../../contracts/slack/thread-fold.js';
import type { Block } from '../../../contracts/slack/message-writer.js';
import { toSlack } from '../post-card.js';
import type { Entry, Fixture } from './record.js';

const DIR = path.join(import.meta.dirname, 'fixtures');
const READS = new Set(['conversations.info', 'users.info', 'auth.test']);
const FOLDED = new Set((process.env.FOLDED ?? 'append-refused,edit-idle,approval,approval-stopped,inline-steer,notice-failure,question-partial,steer-held,background-agent,card,channel,compaction,file,interrupted,multi-block,normal,paywall,paywall-spoken,question,requests,rotation,silent,steer-taken,stream-refused-once,stream-unavailable,subagent-tools,tool-across-request,tool-only,unaddressed-spoken').split(','));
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

/** `lost`: what the fold said to the log; `fail`: Slack refuses these calls, whatever the recording says. */
function run(fx: Fixture, lost: string[] = [], fail?: (method: string, args: Record<string, unknown>) => string | undefined): Call[] {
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
      if (c.to === 'log') {
        lost.push(`${c.key}: ${c.lost.what} ${c.lost.code ?? ''}${c.lost.ref === undefined ? '' : ` of ${c.lost.ref}`}`);
        continue;
      }
      const person = c.person ?? 'U1';
      const { method, args } = c.to === 'thread' ? noteCall(place(fx), c.text) : c.to === 'channel' ? barCall(place(fx).channel, c.bar) : c.to === 'file' ? fileCalls(c.file, place(fx), c.op === 'share' ? c.slack : '')[c.op === 'upload' ? 0 : 1] : c.to === 'session' ? statusCall({ ...place(fx), title: 'golden', userId: person }, c.status) : messageCall({ ...place(fx), recipientUserId: person, recipientTeamId: 'T1' }, c.intent, c.status);
      made.push({ at, method, args });
      const k = (nth.get(method) ?? 0) + 1;
      nth.set(method, k);
      const a = answers.get(method)?.[k - 1];
      const error = fail?.(method, args as Record<string, unknown>) ?? a?.error;
      landing.push({ at: at + (a?.ms ?? LATENCY_MS), seq: ++seq, call: c, method, ...(error ? { error } : {}) });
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
      continue;
    }
    const x = e.in === 'event' ? e.event : e.delta;
    for (const input of read(r, x, { card: (spec) => toSlack(spec as Parameters<typeof toSlack>[0]) as { text: string; blocks: Block[] } })) {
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

describe('a Slack call that fails for good is said to the log', () => {
  const fixture = (name: string): Fixture => JSON.parse(readFileSync(path.join(DIR, `${name}.json`), 'utf8'));
  const lostIn = (name: string, fail?: (method: string) => string | undefined) => {
    const lost: string[] = [];
    run(fixture(name), lost, fail);
    return lost;
  };
  const refuse = (...methods: string[]) => (method: string) => (methods.some((m) => method.startsWith(m)) ? 'refused_here' : undefined);

  it('nothing is lost in what was recorded, where every refusal is recovered from', () => {
    for (const file of readdirSync(DIR).filter((f) => f.endsWith('.json'))) expect(lostIn(file.replace('.json', '')), file).toEqual([]);
  });
  it('a file whose bytes do not go up, or that cannot be shown', () => {
    expect(lostIn('file', refuse('files.getUploadURLExternal'))).toEqual([expect.stringMatching(/^file\.\d+: file refused_here of at#1$/)]);
    expect(lostIn('file', refuse('files.completeUploadExternal'))).toEqual([expect.stringMatching(/^file\.\d+: file refused_here of at#1$/)]);
  });
  it('a card, a question, a note, and a reply no write of which takes, each with the id the log knows it by', () => {
    expect(lostIn('card', refuse('chat.postMessage'))).toContainEqual(expect.stringMatching(/^card\.\d+: card refused_here of cd#1$/));
    expect(lostIn('question', refuse('chat.postMessage'))).toContainEqual(expect.stringMatching(/^ask\.(.+): ask refused_here of \1$/));
    const notes = readdirSync(DIR).flatMap((f) => lostIn(f.replace('.json', ''), refuse('chat.postMessage')).filter((l) => /^note\..+: note refused_here$/.test(l)));
    expect(notes.length).toBeGreaterThan(0);
    expect(lostIn('normal', refuse('chat.startStream', 'chat.postMessage'))).toEqual([expect.stringMatching(/^(.+)\.\d+: reply refused_here of \1$/)]);
    expect(lostIn('normal', refuse('chat.startStream', 'chat.postMessage'))[0]).toMatch(/ of tn#\d+$/);
  });
  it('status, the context bar and a step that only ends a stream are not', () => {
    expect(lostIn('channel', refuse('assistant.threads.setStatus', 'bookmarks', 'conversations', 'chat.stopStream'))).toEqual([]);
  });
});

describe('a message begun again from kept state never gets shorter', () => {
  const SEEN = 'One two three. ';
  const LATER = 'Four five six. ';
  const REST = 'Seven.';
  /** A fold with a driver that holds the clock; `answer` says what Slack answers a call, or nothing to leave it out. */
  function driver(f: Fold, calls: FoldCall[] = []) {
    let now = 1_000;
    let due: number | undefined;
    const give = (i: In) => {
      const o = step(f, { ...i, at: now } as FoldInput);
      calls.push(...o.calls);
      due = o.wake;
    };
    return {
      f,
      calls,
      give,
      heard: (record: Heard) => give({ type: 'record', turn: 'tn_1', record }),
      /** Let the clock run, giving each wake that comes due. */
      pass(ms: number) {
        const end = now + ms;
        for (let spins = 0; due !== undefined && due <= end; spins++) {
          if (spins > 200) throw new Error(`a wake at ${due} that asks for itself again`);
          now = Math.max(now, due);
          give({ type: 'wake' });
        }
        now = end;
      },
    };
  }
  const text = (c: FoldCall) => JSON.stringify(c);
  const toReply = (calls: FoldCall[]) => calls.filter((c) => c.to === 'message' && c.message === 'tn_1.1');
  /** A turn whose reply is being written: `SEEN` is flushed and its call is out. */
  function begun(streaming: boolean) {
    const d = driver(fold({ session: { cwd: '/w', mode: 'default' }, streaming }));
    d.give({ type: 'message', turn: 'tn_1', person: 'U1', addressed: true });
    d.heard({ t: 'request', phase: 'start' });
    d.heard({ t: 'block', phase: 'start', id: 'b1', kind: 'text' });
    d.heard({ t: 'live', kind: 'text', id: 'b1', delta: SEEN });
    d.pass(2_000);
    return d;
  }
  /** The kept state taken up by another driver: held, the calls that were out sent again as `again` says. */
  function taken(kept: { fold: Fold; out: FoldCall[] }) {
    const d = driver(kept.fold);
    const resent = kept.out.filter((c) => again(d.f, c, true));
    d.give({ type: 'woken', hold: true });
    return { ...d, resent };
  }
  const keep = (d: ReturnType<typeof driver>, out: FoldCall[]) => structuredClone({ fold: d.f, out });
  /** The block goes on and ends: the fold comes to have all the message shows, and more. */
  function ends(d: ReturnType<typeof driver>) {
    d.heard({ t: 'live', kind: 'text', id: 'b1', delta: LATER });
    d.pass(5_000);
    expect(toReply(d.calls), 'nothing is sent to a held message').toEqual([]);
    d.heard({ t: 'live', kind: 'text', id: 'b1', delta: REST });
    d.heard({ t: 'block', phase: 'end', id: 'b1', kind: 'text' });
  }
  /** Answer the calls to the reply as they come, with the clock still, until none is out. */
  function settle(d: ReturnType<typeof driver>, from = 0) {
    const written: FoldCall[] = [];
    for (let i = from; i < d.calls.length; i++) {
      const c = d.calls[i]!;
      if (c.to !== 'message' || c.message !== 'tn_1.1') continue;
      written.push(c);
      if (written.length > 20) throw new Error(`calls without end: ${written.map((w) => w.to === 'message' && w.intent.op).join(' ')}`);
      d.give({ type: 'done', call: c.n, ts: '5.0' });
    }
    return written;
  }

  it('a start that was out when the state was kept, and had made the stream', () => {
    const d = begun(true);
    const start = toReply(d.calls).at(-1)!;
    expect(start.to === 'message' && start.intent.op).toBe('start');
    const kept = keep(d, [start]);
    // What the first driver went on to do, which the kept state does not know: the stream was made, and LATER appended.
    const t = taken(kept);
    expect(t.resent.map((c) => c.n)).toEqual([start.n]);
    t.give({ type: 'done', call: start.n, ts: '5.0', earlier: true });
    ends(t);
    const written = settle(t);
    expect(written.map((c) => c.to === 'message' && c.intent.op)).toEqual(['stop', 'update']);
    expect(text(written[1]!)).toContain(SEEN + LATER + REST);
  });

  it('what a woken state reads back from the log is old: it does not end the hold, and the first record that is new does', () => {
    const d = begun(true);
    const start = toReply(d.calls).at(-1)!;
    const kept = keep(d, [start]);
    // What the first driver went on to do, which the kept state does not know: b1 ended, and LATER of a block b2
    // went out in the same message. The log has b1's end; the taker reads it first, from its kept cursor.
    const t = taken(kept);
    t.give({ type: 'done', call: start.n, ts: '5.0', earlier: true });
    const before = t.calls.length;
    t.heard({ t: 'live', kind: 'text', id: 'b1', delta: LATER });
    t.give({ type: 'record', turn: 'tn_1', record: { t: 'block', phase: 'end', id: 'b1', kind: 'text' }, old: true });
    t.pass(5_000);
    expect(settle(t, before), 'the message may show a block after b1: written whole now, it could get shorter').toEqual([]);
    expect(t.f.held, 'still held').toBeDefined();
    // The block that is heard as it happens: the fold has all the message shows.
    t.heard({ t: 'block', phase: 'start', id: 'b2', kind: 'text' });
    t.heard({ t: 'live', kind: 'text', id: 'b2', delta: REST });
    t.heard({ t: 'block', phase: 'end', id: 'b2', kind: 'text' });
    expect(t.f.held).toBeUndefined();
    const written = settle(t, before);
    expect(written.map((c) => c.to === 'message' && c.intent.op)).toEqual(['stop', 'update']);
    expect(text(written[1]!)).toContain(SEEN + LATER);
    expect(text(written[1]!)).toContain(REST);
  });

  it('a post that was out, in a workspace that does not stream', () => {
    const d = begun(false);
    const post = toReply(d.calls).at(-1)!;
    expect(post.to === 'message' && post.intent.op).toBe('post');
    const t = taken(keep(d, [post]));
    expect(t.resent.map((c) => c.n)).toEqual([post.n]);
    t.give({ type: 'done', call: post.n, ts: '5.0', earlier: true });
    ends(t);
    const written = settle(t);
    expect(written.map((c) => c.to === 'message' && c.intent.op)).toEqual(['update']);
    expect(text(written[0]!)).toContain(SEEN + LATER + REST);
  });

  it('an update that was out is not sent again: it would put back older text', () => {
    const d = begun(false);
    d.give({ type: 'done', call: toReply(d.calls).at(-1)!.n, ts: '5.0' });
    d.heard({ t: 'live', kind: 'text', id: 'b1', delta: 'and. ' });
    d.pass(2_000);
    const update = toReply(d.calls).at(-1)!;
    expect(update.to === 'message' && update.intent.op).toBe('update');
    const t = taken(keep(d, [update]));
    expect(t.resent).toEqual([]);
    ends(t);
    const written = settle(t);
    expect(written.map((c) => c.to === 'message' && c.intent.op)).toEqual(['update']);
    expect(text(written[0]!)).toContain(SEEN + 'and. ' + LATER + REST);
  });

  it('a stop that was out, of a stream being ended to be written whole: the stream is ended again before the write', () => {
    const d = begun(true);
    d.give({ type: 'done', call: toReply(d.calls).at(-1)!.n, ts: '5.0' });
    d.heard({ t: 'live', kind: 'text', id: 'b1', delta: 'and. ' });
    d.pass(2_000);
    // The append's answer is lost: the stream is ended, to be written whole. That stop is out when the state is kept.
    d.give({ type: 'unknown', call: toReply(d.calls).at(-1)!.n });
    const stop = toReply(d.calls).at(-1)!;
    expect(stop.to === 'message' && stop.intent.op).toBe('stop');
    const t = taken(keep(d, [stop]));
    expect(t.resent).toEqual([]);
    ends(t);
    const written = settle(t);
    // Without the stop Slack refuses the update (the stream still runs), and the reply is lost.
    expect(written.map((c) => c.to === 'message' && c.intent.op)).toEqual(['stop', 'update']);
    expect(text(written[1]!)).toContain(SEEN + 'and. ' + LATER + REST);
  });

  it('a start that had not made the stream opens it, and the message goes on', () => {
    const d = begun(true);
    const start = toReply(d.calls).at(-1)!;
    const t = taken(keep(d, [start]));
    t.give({ type: 'done', call: start.n, ts: '5.0' });
    t.heard({ t: 'live', kind: 'text', id: 'b1', delta: LATER });
    t.pass(2_000);
    expect(toReply(t.calls).map((c) => c.to === 'message' && c.intent.op)).toEqual(['append']);
  });

  it('a message closed while its start is still out is written whole when the start answers', () => {
    const d = begun(true);
    const start = toReply(d.calls).at(-1)!;
    const t = taken(keep(d, [start]));
    t.heard({ t: 'live', kind: 'text', id: 'b1', delta: LATER + REST });
    t.heard({ t: 'block', phase: 'end', id: 'b1', kind: 'text' });
    t.pass(5_000);
    expect(toReply(t.calls)).toEqual([]);
    t.give({ type: 'done', call: start.n, ts: '5.0', earlier: true });
    const written = settle(t);
    expect(written.map((c) => c.to === 'message' && c.intent.op)).toEqual(['stop', 'update']);
    expect(text(written[1]!)).toContain(SEEN + LATER + REST);
  });
  describe('given up (`left`): closed with the text the log holds', () => {
    const ops = (calls: FoldCall[]) => calls.map((c) => c.to === 'message' && c.intent.op);
    /** The text a call adds to its stream. */
    const said = (c: FoldCall) => (c.to === 'message' && 'chunks' in c.intent ? c.intent.chunks.map((k) => (k.type === 'markdown_text' ? k.text : '')).join('').trim() : '');

    it('text the log holds that was not sent goes with the stop, once', () => {
      const d = begun(true);
      d.give({ type: 'done', call: toReply(d.calls).at(-1)!.n, ts: '5.0' });
      d.heard({ t: 'live', kind: 'text', id: 'b1', delta: LATER + REST });
      const from = d.calls.length;
      d.give({ type: 'left', text: { 'tn_1.1': SEEN.length + LATER.length } });
      const after = d.calls.slice(from);
      expect(after).toMatchObject([{ to: 'message', message: 'tn_1.1', intent: { op: 'stop', ts: '5.0' } }]);
      expect(said(after[0]!)).toBe(LATER.trim());
      d.give({ type: 'done', call: after[0]!.n });
      d.pass(60_000);
      expect(d.calls.length).toBe(from + 1);
    });

    it('a stop with text whose outcome is not known: the stream is stopped again with nothing, then the message written whole', () => {
      const d = begun(true);
      d.give({ type: 'done', call: toReply(d.calls).at(-1)!.n, ts: '5.0' });
      d.heard({ t: 'live', kind: 'text', id: 'b1', delta: LATER + REST });
      const from = d.calls.length;
      d.give({ type: 'left', text: { 'tn_1.1': SEEN.length + LATER.length } });
      d.give({ type: 'unknown', call: d.calls.at(-1)!.n });
      d.give({ type: 'done', call: d.calls.at(-1)!.n });
      const after = d.calls.slice(from);
      expect(ops(after)).toEqual(['stop', 'stop', 'update']);
      expect(after[1]).toMatchObject({ intent: { chunks: [] } });
      expect(text(after[2]!)).toContain(SEEN + LATER.trim());
      expect(text(after[2]!)).not.toContain(REST);
      d.give({ type: 'done', call: after[2]!.n });
      d.pass(60_000);
      expect(d.calls.length).toBe(from + 3);
    });

    it('begun again from kept state while its stop with text was out: stopped with nothing, then written whole, once', () => {
      const d = begun(true);
      d.give({ type: 'done', call: toReply(d.calls).at(-1)!.n, ts: '5.0' });
      d.heard({ t: 'live', kind: 'text', id: 'b1', delta: LATER + REST });
      const from = d.calls.length;
      d.give({ type: 'left', text: { 'tn_1.1': SEEN.length + LATER.length } });
      d.give({ type: 'woken' });
      d.give({ type: 'done', call: d.calls.at(-1)!.n });
      const after = d.calls.slice(from);
      expect(ops(after)).toEqual(['stop', 'stop', 'update']);
      expect(after[1]).toMatchObject({ intent: { chunks: [] } });
      expect(text(after[2]!)).toContain(SEEN + LATER.trim());
      expect(text(after[2]!)).not.toContain(REST);
      d.give({ type: 'done', call: after[2]!.n });
      d.give({ type: 'woken' });
      d.pass(60_000);
      expect(d.calls.length, 'a fold that has closed everything asks for nothing when it wakes').toBe(from + 3);
    });

    it('begun again from kept state while an append was out when it was given up: stopped, then written whole', () => {
      const d = begun(true);
      d.give({ type: 'done', call: toReply(d.calls).at(-1)!.n, ts: '5.0' });
      d.heard({ t: 'live', kind: 'text', id: 'b1', delta: LATER });
      d.pass(2_000);
      expect(ops(toReply(d.calls)).at(-1)).toBe('append');
      const from = d.calls.length;
      d.give({ type: 'left', text: { 'tn_1.1': SEEN.length + LATER.length } });
      expect(d.calls.length, 'the close waits for the append').toBe(from);
      // The append is not sent again, and no answer of it comes: without this the stream would run on.
      d.give({ type: 'woken' });
      const after = settle(d, from);
      expect(ops(after)).toEqual(['stop', 'update']);
      expect(text(after[1]!)).toContain(SEEN + LATER.trim());
    });

    it('an append that was never sent: what it carried goes with the stop as far as the log holds it', () => {
      const d = begun(true);
      d.give({ type: 'done', call: toReply(d.calls).at(-1)!.n, ts: '5.0' });
      d.heard({ t: 'live', kind: 'text', id: 'b1', delta: LATER });
      d.pass(2_000);
      const append = d.calls.at(-1)!;
      expect(ops([append])).toEqual(['append']);
      d.heard({ t: 'live', kind: 'text', id: 'b1', delta: REST });
      const from = d.calls.length;
      d.give({ type: 'left', text: { 'tn_1.1': SEEN.length + LATER.length } });
      d.give({ type: 'failed', call: append.n, code: 'not_sent' });
      expect(d.calls.slice(from)).toMatchObject([{ intent: { op: 'stop', ts: '5.0' } }]);
      expect(said(d.calls.at(-1)!)).toBe(LATER.trim());
    });

    it('an append that was never sent, with more than the log holds: the stop carries only what it holds', () => {
      const d = begun(true);
      d.give({ type: 'done', call: toReply(d.calls).at(-1)!.n, ts: '5.0' });
      d.heard({ t: 'live', kind: 'text', id: 'b1', delta: LATER });
      d.pass(2_000);
      const append = d.calls.at(-1)!;
      const from = d.calls.length;
      d.give({ type: 'left', text: { 'tn_1.1': SEEN.length + 3 } });
      d.give({ type: 'failed', call: append.n, code: 'not_sent' });
      expect(d.calls.slice(from)).toMatchObject([{ intent: { op: 'stop', ts: '5.0' } }]);
      expect(said(d.calls.at(-1)!)).toBe(LATER.slice(0, 3));
    });

    it('an edited message is written once with the text the log holds', () => {
      const d = begun(false);
      d.give({ type: 'done', call: toReply(d.calls).at(-1)!.n, ts: '5.0' });
      d.heard({ t: 'live', kind: 'text', id: 'b1', delta: LATER + REST });
      const from = d.calls.length;
      d.give({ type: 'left', text: { 'tn_1.1': SEEN.length + LATER.length } });
      const after = d.calls.slice(from);
      expect(ops(after)).toEqual(['update']);
      expect(text(after[0]!)).toContain(SEEN + LATER.trim());
      expect(text(after[0]!)).not.toContain(REST);
      d.give({ type: 'done', call: after[0]!.n });
      d.pass(60_000);
      expect(d.calls.length).toBe(from + 1);
    });

    it('a stream is stopped with nothing added when the log holds no more, and nothing else is ever asked for', () => {
      const d = begun(true);
      d.give({ type: 'done', call: toReply(d.calls).at(-1)!.n, ts: '5.0' });
      d.heard({ t: 'live', kind: 'text', id: 'b1', delta: LATER });
      const from = d.calls.length;
      d.give({ type: 'left', text: {} });
      const after = d.calls.slice(from);
      expect(after).toMatchObject([{ to: 'message', message: 'tn_1.1', intent: { op: 'stop', ts: '5.0', chunks: [] } }]);
      expect(after[0]).not.toHaveProperty('status');
      d.give({ type: 'done', call: after[0]!.n });
      d.heard({ t: 'block', phase: 'end', id: 'b1', kind: 'text' });
      d.heard({ t: 'turn_ended', reason: 'done' });
      d.pass(60_000);
      expect(d.calls.length, 'the log it folded is not the log any more').toBe(from + 1);
    });

    it('a stop whose outcome is not known is made again', () => {
      const d = begun(true);
      d.give({ type: 'done', call: toReply(d.calls).at(-1)!.n, ts: '5.0' });
      const from = d.calls.length;
      d.give({ type: 'left' });
      d.give({ type: 'unknown', call: d.calls.at(-1)!.n });
      expect(ops(d.calls.slice(from))).toEqual(['stop', 'stop']);
    });

    it('with its start still out, the stream is stopped once the start has answered', () => {
      const d = begun(true);
      const start = toReply(d.calls).at(-1)!;
      const from = d.calls.length;
      d.give({ type: 'left' });
      expect(d.calls.length).toBe(from);
      d.give({ type: 'done', call: start.n, ts: '5.0' });
      expect(d.calls.slice(from)).toMatchObject([{ intent: { op: 'stop', ts: '5.0', chunks: [] } }]);
    });

    it('with an append out, the stop follows it whatever it answered', () => {
      const d = begun(true);
      d.give({ type: 'done', call: toReply(d.calls).at(-1)!.n, ts: '5.0' });
      d.heard({ t: 'live', kind: 'text', id: 'b1', delta: LATER });
      d.pass(2_000);
      const append = d.calls.at(-1)!;
      expect(ops([append])).toEqual(['append']);
      const from = d.calls.length;
      d.give({ type: 'left' });
      d.give({ type: 'unknown', call: append.n });
      expect(ops(d.calls.slice(from))).toEqual(['stop']);
    });

    it('an edited message is left as it is when the log holds no more', () => {
      const d = begun(false);
      d.give({ type: 'done', call: toReply(d.calls).at(-1)!.n, ts: '5.0' });
      d.heard({ t: 'live', kind: 'text', id: 'b1', delta: LATER });
      const from = d.calls.length;
      d.give({ type: 'left', text: {} });
      d.pass(60_000);
      expect(d.calls.slice(from)).toEqual([]);
    });

    it('a held message is stopped too, and not written', () => {
      const d = begun(true);
      d.give({ type: 'done', call: toReply(d.calls).at(-1)!.n, ts: '5.0' });
      const t = taken(keep(d, []));
      t.give({ type: 'left' });
      expect(ops(t.calls)).toEqual(['stop']);
      t.give({ type: 'done', call: t.calls[0]!.n });
      expect(ops(t.calls)).toEqual(['stop']);
    });

    it('a fold that begins after it makes its own messages', () => {
      const d = driver(fold({ session: { cwd: '/w', mode: 'default' }, from: { epoch: 2, seq: 7 } }));
      d.give({ type: 'message', turn: 'tn_1', person: 'U1', addressed: true });
      d.heard({ t: 'request', phase: 'start' });
      d.heard({ t: 'block', phase: 'start', id: 'b1', kind: 'text' });
      d.heard({ t: 'live', kind: 'text', id: 'b1', delta: SEEN });
      d.pass(2_000);
      expect(toReply(d.calls).at(-1)).toMatchObject({ key: 'tn_1.1@2.7', intent: { op: 'start' } });
    });
  });
});
