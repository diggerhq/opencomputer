// The writer of one growing message, as a function: what to send Slack next,
// decided from what the message holds, what was asked of it and how the last
// call ended. It makes no call, reads no clock and keeps no timer; whoever
// drives it does (segment.ts in the runner), so the same decisions can be made
// anywhere the same inputs arrive (design 029, S2).
//
//   step(writer, input) → { intent?, wake?, settled?, streaming? }
//
// Inputs: text and cards to show, the clock (`wake`, and `at` on every input),
// the release of what the message waits behind, a close, and the outcome of
// the one intent that is out. `writer` is plain data (it survives
// JSON.stringify) and `step` changes it in place: at the rate text arrives, a
// copy per delta would be felt.
//
// Invariants:
// - one intent is out at a time; the next is decided from its outcome, so
//   Slack sees one ordered stream of calls per message;
// - nothing is written while the gate is held, and nothing ever once it is
//   dropped;
// - a timed write is at most one: while it is due, out or waiting on the
//   gate, no other is armed;
// - a close waits for what is out, writes what is pending and settles once:
//   true when a stream was stopped (the stop carries the session's status).
//
// What the calls mean (streaming, a card's details appended and not replaced,
// the stream Slack ends after ten minutes, the edit-mode fallback) is said in
// segment.ts.

import type { AnyChunk, KnownBlock } from '@slack/types';
import { atBreak, renderMarkdown, taskChunk, taskKey } from './message-render.js';

export type TaskStatus = 'pending' | 'in_progress' | 'complete' | 'error';
export interface Task {
  id: string;
  /** Tool name (Bash, Read, …), for compact summaries; not rendered. */
  name?: string;
  title: string;
  status: TaskStatus;
  details?: string;
  elapsed?: string;
  output?: string;
  /** Settled for good (a closed run): details and output can be sent. */
  final?: boolean;
  /** Waiting on the person (an open prompt): its timer stands still. Not rendered. */
  waiting?: boolean;
  /** The turn's opening `Started` card (timeline.ts), not a step. Not rendered. */
  opening?: boolean;
  /** Still running when the turn ended. Not rendered. */
  interrupted?: boolean;
}

export type Item = { kind: 'text'; text: string } | { kind: 'task'; task: Task };
/** Queued for the next flush; task chunks are built at flush time from the card's latest state. */
type Pending = { type: 'markdown_text'; text: string } | { type: 'task'; id: string };

/** A call to make, without where it goes: the driver knows the channel, the thread and the recipient. */
export type Intent =
  /** `placeholder`: it shows only the opening card. */
  | { op: 'start'; chunks: AnyChunk[]; placeholder: boolean }
  | { op: 'append'; ts: string; chunks: AnyChunk[] }
  /** The driver adds the session's status, decided when the call is made. */
  | { op: 'stop'; ts: string; chunks: AnyChunk[]; blocks?: KnownBlock[] }
  | { op: 'post'; blocks: KnownBlock[]; placeholder: boolean }
  | { op: 'update'; ts: string; blocks: KnownBlock[] }
  | { op: 'delete'; ts: string };

/** `at`: the clock when it happened, in ms on any steady scale (the runner's is `performance.now()`). */
export type Input = { at: number } & (
  | { type: 'text'; delta: string }
  /** `tick`: only the card's timer changed. */
  | { type: 'task'; task: Task; tick?: boolean }
  /** The time `wake` asked for has come. */
  | { type: 'wake' }
  /** What the message waited behind is settled; `show` false: it is never posted. */
  | { type: 'release'; show: boolean }
  | { type: 'close'; blocks?: KnownBlock[] }
  /** Remove the message, if one was posted. After the close has settled. */
  | { type: 'discard' }
  /** The intent out succeeded; `ts`: the message it made. */
  | { type: 'done'; ts?: string }
  /** It failed. `code`: Slack's error; `message`: the exception's, when Slack gave none. */
  | { type: 'failed'; code?: string; message?: string }
);

export interface Out {
  intent?: Intent;
  /** Give a `wake` in this many ms from the input's `at`. One is armed at a time; `writer.due` undefined disarms it. */
  wake?: number;
  /** The close is through: true when a stream was stopped. */
  settled?: boolean;
  /** Streaming is refused for every message of this workspace and token: open the next writers in edit mode. */
  streaming?: false;
}

/** Why a call is out: a timed flush, the flush that opens a closing message, the one after a refused stop, or the close's last call. */
type Ctx = 'timed' | 'pre' | 're' | 'final';
export type Shown = Record<string, { details: string; output: string }>;

export interface Writer {
  mode: 'native' | 'edit';
  flushMs: number;
  gate: 'held' | 'open' | 'dropped';
  ts?: string;
  size: number;
  items: Item[];
  pending: Pending[];
  /** Per card, the details/output this message already shows (Slack appends them). */
  sent: Shown;
  /** Pending cards with a change beyond their timer. */
  real: Record<string, true>;
  /** Slack ended the stream; a new one opens only for a real change. */
  ended: boolean;
  started: boolean;
  /** Writes keep their cadence across idle gaps: native from when one began, edits from when one ended. */
  lastFlush?: number;
  /** When the armed wake is due. */
  due?: number;
  /** A timed flush is waiting (on the gate, on the call out) or out. */
  flushing: boolean;
  closed: boolean;
  blocks?: KnownBlock[];
  settled?: boolean;
  /** The intent out, and what it carried, to put back if it fails. */
  call?: { op: Intent['op']; ctx: Ctx; queued?: Pending[]; real?: string[]; sent?: Shown; md?: string };
  /** Edit mode: the markdown the message shows, so a write that would change nothing is not made. */
  shown?: string;
}

const EDIT_FLUSH_MS = 1200;
const ROTATE_AT_CHARS = 9000;
/**
 * Past this a message rotates even mid-markdown. Edit mode renders the last
 * 11,500 chars (Slack's markdown block holds 12,000), so this leaves room for
 * one large emit to land before the rotation without clipping the top.
 */
const ROTATE_HARD_CHARS = 10000;
/** startStream errors that hold for every message of this workspace and token, not just this one. */
const STREAMING_UNAVAILABLE = new Set(['missing_scope', 'not_allowed_token_type', 'unknown_method', 'feature_not_enabled', 'paid_only', 'paid_teams_only']);

/** `gated`: nothing is posted before a `release`. */
export function writer(o: { streaming: boolean; flushMs: number; gated: boolean }): Writer {
  return { mode: o.streaming ? 'native' : 'edit', flushMs: o.flushMs, gate: o.gated ? 'held' : 'open', size: 0, items: [], pending: [], sent: {}, real: {}, ended: false, started: false, flushing: false, closed: false };
}

// Text can only arm a wake. The runner calls this same transition directly
// to avoid allocating an Input and an Out for every model delta.
export function appendText(s: Writer, delta: string, at: number) {
  if (!delta || s.closed) return;
  const last = s.items.at(-1);
  if (last?.kind === 'text') last.text += delta;
  else s.items.push({ kind: 'text', text: delta });
  const lp = s.pending.at(-1);
  if (lp?.type === 'markdown_text') lp.text += delta;
  else s.pending.push({ type: 'markdown_text', text: delta });
  s.size += delta.length;
  return schedule(s, at);
}

export function step(s: Writer, i: Input): Out {
  const out: Out = {};
  switch (i.type) {
    case 'text':
      out.wake = appendText(s, i.delta, i.at);
      break;
    case 'task': {
      if (s.closed) break;
      const t = i.task;
      if (!i.tick) s.real[taskKey(t.id)] = true;
      const item = find(s, t.id);
      // A card is updated many times (rolling runs, timers); count its current size once.
      s.size += taskSize(t) - (item ? taskSize(item.task) : 0);
      if (item) item.task = { ...t };
      else s.items.push({ kind: 'task', task: { ...t } });
      if (!s.pending.some((c) => c.type === 'task' && c.id === t.id)) s.pending.push({ type: 'task', id: t.id });
      out.wake = schedule(s, i.at);
      // The opening card goes out at once and so does the first real thing after it, not a flush interval later.
      if (t.opening && t.status === 'in_progress') s.started = false;
      break;
    }
    case 'wake':
      if (s.due === undefined) break;
      s.due = undefined;
      s.flushing = true;
      advance(s, i.at, out);
      break;
    case 'release':
      if (s.gate !== 'held') break;
      s.gate = i.show ? 'open' : 'dropped';
      advance(s, i.at, out);
      break;
    case 'close':
      if (s.closed) break;
      s.closed = true;
      s.blocks = i.blocks;
      s.due = undefined;
      advance(s, i.at, out);
      break;
    case 'discard':
      if (s.ts && !s.call) emit(s, out, { op: 'delete', ts: s.ts }, { ctx: 'final' });
      break;
    case 'done':
    case 'failed':
      landed(s, i, out);
      break;
  }
  return out;
}

// ---- what a driver and the session ask of a message ----

export const isEmpty = (s: Writer) => s.items.length === 0;

/** Tasks still running in this message (so a rotation can mark them as moved). */
export const openTasks = (s: Writer): Task[] => s.items.flatMap((i) => (i.kind === 'task' && i.task.status === 'in_progress' ? [i.task] : []));

export const endsWithText = (s: Writer) => s.items.at(-1)?.kind === 'text';

/**
 * Big enough that output should continue in a new message, at a point where
 * the cut can't break markdown: splitting a code fence or a link leaves both
 * halves as raw text.
 */
export function isFull(s: Writer) {
  if (s.size > ROTATE_HARD_CHARS) return true;
  const last = s.items.at(-1);
  return s.size > ROTATE_AT_CHARS && (last?.kind !== 'text' || atBreak(last.text));
}

/** Cards that are steps: an opening card that ended as `✓ Started` is not one. */
export const cards = (s: Writer) => s.items.filter((i) => i.kind === 'task' && !isOpened(i.task)).length;

/** The opening card that ended as `✓ Started` (text came first): no step happened. */
export const isOpened = (t: Task) => !!t.opening && t.status === 'complete';

// ---- the steps ----

function emit(s: Writer, out: Out, intent: Intent, carried: Omit<NonNullable<Writer['call']>, 'op'>) {
  s.call = { op: intent.op, ...carried };
  out.intent = intent;
}

function schedule(s: Writer, at: number) {
  if (s.due !== undefined || s.closed || s.flushing) return;
  const elapsed = s.lastFlush === undefined ? 0 : at - s.lastFlush;
  const delay = !s.started || s.lastFlush === undefined ? 0 : Math.max(0, (s.mode === 'native' ? s.flushMs : EDIT_FLUSH_MS) - elapsed);
  s.started = true;
  s.due = at + delay;
  return delay;
}

/** Begin what waits, in order: the timed flush, then the close. */
function advance(s: Writer, at: number, out: Out) {
  if (s.call || s.gate === 'held') return;
  if (s.gate === 'dropped') return void (s.closed && s.settled === undefined && settle(s, false, out));
  if (s.flushing) {
    // An edit that renders identically spends no Slack call or rate budget.
    if (s.mode === 'native') s.lastFlush = at;
    if (!flush(s, 'timed', out)) flushed(s, 'timed', true, at, out);
    return;
  }
  if (!s.closed || s.settled !== undefined) return;
  if (s.mode === 'native' && !s.ts && flush(s, 'pre', out)) return; // opens the stream with what is pending
  close(s, out);
}

/** The close, once the message is open (or has nothing to open with). */
function close(s: Writer, out: Out) {
  if (s.mode === 'edit') return void (render(s, 'final', s.blocks, out) || settle(s, false, out));
  if (!s.ts) return s.blocks ? emit(s, out, { op: 'post', blocks: s.blocks, placeholder: false }, { ctx: 'final' }) : settle(s, false, out);
  // A streaming message ends in one call: what is still pending goes with the stop.
  const sent = { ...s.sent };
  const { queued, real, chunks } = take(s);
  emit(s, out, stop(s, chunks), { ctx: 'final', queued, real, sent });
}

const stop = (s: Writer, chunks: AnyChunk[]): Intent => ({ op: 'stop', ts: s.ts!, chunks, ...(s.blocks ? { blocks: s.blocks } : {}) });

function settle(s: Writer, stopped: boolean, out: Out) {
  s.settled = out.settled = stopped;
}

/** A flush is through (`ok` false: its edit-mode write failed): on with what it was for. */
function flushed(s: Writer, ctx: Ctx, ok: boolean, at: number, out: Out) {
  if (ctx === 'timed') {
    s.flushing = false;
    if (s.pending.length) out.wake = schedule(s, at);
    return advance(s, at, out);
  }
  if (!ok) return settle(s, false, out);
  if (ctx === 'pre') return close(s, out);
  if (s.ts) emit(s, out, stop(s, []), { ctx: 'final' });
  else settle(s, false, out);
}

/** The outcome of the intent out. */
function landed(s: Writer, i: Extract<Input, { type: 'done' | 'failed' }>, out: Out) {
  const c = s.call;
  if (!c) return;
  s.call = undefined;
  const ok = i.type === 'done';
  const back = () => {
    for (const id of c.real ?? []) s.real[taskKey(id)] = true;
    s.pending = [...(c.queued ?? []), ...s.pending];
  };
  switch (c.op) {
    case 'start':
      if (i.type === 'done') {
        s.ts = i.ts;
        s.ended = false;
        return flushed(s, c.ctx, true, i.at, out);
      }
      // Carry the original changes into the fallback so a refused post
      // still has something to retry, even if no more text arrives.
      back();
      s.mode = 'edit';
      if (i.code && STREAMING_UNAVAILABLE.has(i.code)) out.streaming = false;
      if (!render(s, c.ctx, undefined, out)) flushed(s, c.ctx, true, i.at, out);
      return;
    case 'append':
      if (i.type === 'done') return flushed(s, c.ctx, true, i.at, out);
      // Typically the stream was closed on Slack's side. What was appended
      // before stays in that message; continue in a new one with only the
      // chunks that didn't land (replaying everything duplicated the turn).
      // Cards in them start fresh in the new message.
      s.ts = undefined;
      s.sent = {};
      s.ended = (i.code ?? i.message) === 'message_not_in_streaming_state';
      back();
      if (!flush(s, c.ctx, out)) flushed(s, c.ctx, true, i.at, out);
      return;
    case 'post':
    case 'update':
      if (c.op === 'post' && i.type === 'done') s.ts = i.ts;
      s.lastFlush = i.at;
      if (ok) s.shown = c.md;
      else {
        s.started = true; // even a refused opening card waits for the retry interval
        back();
      }
      return c.ctx === 'final' ? settle(s, false, out) : flushed(s, c.ctx, ok, i.at, out);
    case 'stop':
      if (ok) return settle(s, true, out);
      if (!c.queued?.length) return settle(s, false, out);
      // The chunks did not go with the stop: append them (or open a new stream), then stop as before.
      s.sent = c.sent ?? {};
      back();
      if (!flush(s, 're', out)) flushed(s, 're', true, i.at, out);
      return;
    case 'delete':
      return;
  }
}

/** The pending chunks, built now from each card's latest state. */
function take(s: Writer) {
  if (s.ended) s.pending = s.pending.filter((c) => c.type !== 'task' || s.real[taskKey(c.id)]);
  const queued = s.pending;
  s.pending = [];
  const real = queued.flatMap((c) => (c.type === 'task' && s.real[taskKey(c.id)] ? (delete s.real[taskKey(c.id)], [c.id]) : []));
  return { queued, real, chunks: queued.flatMap((c): AnyChunk[] => (c.type === 'task' ? chunkOf(s, c.id) : [c])) };
}

/** Write what is pending. False when there was nothing to send. */
function flush(s: Writer, ctx: Ctx, out: Out): boolean {
  if (s.mode === 'edit') return render(s, ctx, undefined, out);
  const { queued, real, chunks } = take(s);
  if (!queued.length) return false;
  if (!s.ts) emit(s, out, { op: 'start', chunks, placeholder: queued.every((c) => c.type === 'task' && isOpening(s, c.id)) }, { ctx, queued, real });
  else emit(s, out, { op: 'append', ts: s.ts, chunks }, { ctx, queued, real });
  return true;
}

const chunkOf = (s: Writer, id: string): AnyChunk[] => {
  const t = find(s, id)?.task;
  return t ? taskChunk(t, s.sent) : [];
};

const find = (s: Writer, id: string) => s.items.find((i): i is { kind: 'task'; task: Task } => i.kind === 'task' && i.task.id === id);

const isOpening = (s: Writer, id: string) => s.items.some((i) => i.kind === 'task' && i.task.id === id && i.task.opening && i.task.status === 'in_progress');

const taskSize = (t: Task) => t.title.length + (t.details?.length ?? 0) + (t.output?.length ?? 0);

// ---- edit-mode fallback ----

/**
 * The whole message as one markdown block, posted or updated. False when there
 * is nothing to show, or nothing the message does not show already: here
 * `pending` only says that something changed, and it is put back when the
 * write fails.
 */
function render(s: Writer, ctx: Ctx, extra: KnownBlock[] | undefined, out: Out): boolean {
  const queued = s.pending;
  s.pending = [];
  const md = renderMarkdown(s.items).slice(-11500);
  if (!extra?.length && (!md || (s.ts && md === s.shown))) return false;
  const blocks = [...(md ? [{ type: 'markdown', text: md } as KnownBlock] : []), ...(extra ?? [])];
  if (s.ts) emit(s, out, { op: 'update', ts: s.ts, blocks }, { ctx, queued, md });
  else emit(s, out, { op: 'post', blocks, placeholder: !extra?.length && s.items.every((i) => i.kind === 'task' && isOpening(s, i.task.id)) }, { ctx, queued, md });
  return true;
}
