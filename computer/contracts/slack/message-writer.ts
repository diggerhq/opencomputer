// The writer of one growing message, as a function: what to send Slack next,
// decided from what the message holds, what was asked of it and how the last
// call ended. It makes no call, reads no clock and keeps no timer; whoever
// drives it does (src/runner/segment.ts today, the platform's thread writer
// next), so the same decisions are made wherever the same inputs arrive
// (design 029, S2 and S4). It lives in contracts/ because both import it: no
// package import, so it builds where the runner's dependencies are absent.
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
// src/runner/segment.ts.

import { atBreak, renderMarkdown, taskChunk, taskKey } from './message-render.js';

/** A chunk of a streamed message as Slack takes it: the two kinds this writer makes (a subset of @slack/types' Chunk). */
export type Chunk =
  | { type: 'markdown_text'; text: string }
  | { type: 'task_update'; id: string; title: string; status: TaskStatus; details?: string; output?: string };
/** A Block Kit block. The writer passes a caller's blocks through untouched and makes one kind itself. */
export type Block = { type: string };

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
  | { op: 'start'; chunks: Chunk[]; placeholder: boolean }
  | { op: 'append'; ts: string; chunks: Chunk[] }
  /** The driver adds the session's status, decided when the call is made. */
  | { op: 'stop'; ts: string; chunks: Chunk[]; blocks?: Block[] }
  /** `text`: what a notification says of it; a blank when it has none. */
  | { op: 'post'; blocks: Block[]; placeholder: boolean; text?: string }
  | { op: 'update'; ts: string; blocks: Block[]; text?: string }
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
  | { type: 'close'; blocks?: Block[] }
  /** Remove the message, if one was posted. After the close has settled. */
  | { type: 'discard' }
  /** The intent out succeeded; `ts`: the message it made. `earlier`: made by an earlier try, so it may hold less than was asked. */
  | { type: 'done'; ts?: string; earlier?: true }
  /** It failed. `code`: Slack's error; `message`: the exception's, when Slack gave none. */
  | { type: 'failed'; code?: string; message?: string }
  /**
   * No answer says whether an append or a stop took; the other calls can be repeated or looked for, so their driver
   * settles them. Also with none out, from a driver that finds a stream open and does not know what it holds.
   */
  | { type: 'unknown' }
  /**
   * What the stream shows may be more than this writer has (it was begun again from a state kept before text that
   * went out): nothing more is sent to the message, so that it never gets shorter, until `sure`. The driver sends a
   * start or a post that was out again, and no other call of this message.
   */
  | { type: 'doubt' }
  /** What this writer has is now at least what the message shows: the stream is ended and the message written whole. */
  | { type: 'sure' }
  /**
   * Whoever shows this message gives it up (the log it was written from was replaced under it): it is closed with
   * the text the log still holds, and no more. `text`: how many characters of this message's text that is (all of
   * it when not said); what was not sent yet beyond it is dropped, what was sent stays, so the message does not get
   * shorter. A message in doubt or held back is closed as it stands: a stream is stopped with nothing added.
   * A call of it that was never sent is answered `failed` with `NOT_SENT`.
   */
  | { type: 'leave'; text?: number }
);

/** The code of a call the driver never sent, answered to a writer that was given up. */
export const NOT_SENT = 'not_sent';

export interface Out {
  intent?: Intent;
  /** Give a `wake` in this many ms from the input's `at`. One is armed at a time; `writer.due` undefined disarms it. */
  wake?: number;
  /** The close is through: true when a stream was stopped. */
  settled?: boolean;
  /** Streaming is refused for every message of this workspace and token: open the next writers in edit mode. */
  streaming?: false;
}

/** Why a call is out: a timed flush, the flush that opens a closing message, the one after a refused stop, or the close's last call. Then two for a stream whose content is in doubt: `rewrite` ends it so that it can be written whole, `restop` repeats a lost stop. */
type Ctx = 'timed' | 'pre' | 're' | 'final' | 'rewrite' | 'restop';
export type Shown = Record<string, { details: string; output: string }>;

export interface Writer {
  mode: 'native' | 'edit';
  flushMs: number;
  gate: 'held' | 'open' | 'dropped';
  /** Held back since a `doubt`: see the input. */
  doubt?: true;
  /** Given up (`leave`) as it stands: only its stream is still ended. */
  left?: true;
  /** Given up (`leave`): the characters of its text that are still written. */
  keep?: number;
  ts?: string;
  size: number;
  items: Item[];
  pending: Pending[];
  /** Per card, the details/output this message already shows (Slack appends them). */
  sent: Shown;
  /** Pending cards with a change beyond their timer. */
  real: Record<string, true>;
  /** What an earlier message of this writer shows, its stream ended by Slack: this many characters of text, and these cards. */
  before?: { text: number; tasks: Record<string, true> };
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
  blocks?: Block[];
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
  // A message's first text goes out on the event, as the first thing after the opening card does: behind a
  // card it would wait a whole flush interval. What follows keeps the cadence.
  if (last?.kind !== 'text' && !s.items.some((i) => i.kind === 'text')) s.started = false;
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
      if (s.before && !(i.tick && s.ended)) delete s.before.tasks[taskKey(t.id)];
      const item = find(s, t.id);
      // A card is updated many times (rolling runs, timers); count its current size once.
      s.size += taskSize(t) - (item ? taskSize(item.task) : 0);
      if (item) item.task = { ...t };
      else s.items.push({ kind: 'task', task: { ...t } });
      if (!s.pending.some((c) => c.type === 'task' && c.id === t.id)) s.pending.push({ type: 'task', id: t.id });
      out.wake = schedule(s, i.at);
      // The opening card goes out at once and so does the first real thing after it, not a flush interval later.
      if (t.opening && t.status === 'in_progress' && !item && s.items.length === 1) s.started = false;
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
      // The message ends here whatever it shows: written whole, then closed.
      if (s.doubt) sure(s, i.at, out);
      else advance(s, i.at, out);
      break;
    case 'doubt': {
      const op = s.call?.op;
      // A start or a post that was out is sent again, and its answer says whether it had made the message before.
      const making = op === 'start' || op === 'post';
      // Nothing of it is shown, or nothing was added since it closed: as when a call's outcome is not known.
      if (s.closed || s.settled !== undefined || (!s.ts && !making)) landed(s, { type: 'unknown', at: i.at }, out);
      else {
        if (!making) s.call = undefined;
        // A stop that was out is not sent again, so the stream it was to end may still run: it is ended first.
        if (op === 'stop') s.mode = 'native';
        s.doubt = true;
        s.shown = undefined; // it may show more than the last write this knows of
      }
      break;
    }
    case 'sure':
      if (s.doubt) sure(s, i.at, out);
      break;
    case 'leave':
      if (s.left || s.keep !== undefined || s.settled !== undefined) break;
      s.due = s.blocks = undefined;
      s.flushing = false;
      if (s.doubt || s.gate !== 'open') {
        // What it shows is not known, or it was not to be shown yet: nothing of it is written.
        s.left = s.closed = true;
        s.doubt = undefined;
        s.pending = [];
        s.real = {};
        if (s.gate === 'held') s.gate = 'dropped';
        if (!s.call) leave(s, out);
        break;
      }
      // Closed as any message is, with what is pending of the text the log holds.
      s.keep = i.text ?? Number.MAX_SAFE_INTEGER;
      cut(s);
      s.closed = true;
      advance(s, i.at, out);
      break;
    case 'discard':
      if (s.ts && !s.call) emit(s, out, { op: 'delete', ts: s.ts }, { ctx: 'final' });
      break;
    case 'done':
    case 'failed':
    case 'unknown':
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
  // A held flush or a replacement stream can take the first text without scheduling another wake.
  // Consume its immediate write here as well, so the next delta keeps the normal cadence.
  if (!s.started && carried.queued?.some((c) => c.type === 'markdown_text')) s.started = true;
  s.call = { op: intent.op, ...carried };
  out.intent = intent;
}

function schedule(s: Writer, at: number) {
  if (s.closed || s.flushing) return;
  // A wake that is armed stands, unless what came is to go at once: then it is due now.
  if (s.due !== undefined && (s.started || s.due <= at)) return void (s.started = true);
  const elapsed = s.lastFlush === undefined ? 0 : at - s.lastFlush;
  const delay = !s.started || s.lastFlush === undefined ? 0 : Math.max(0, (s.mode === 'native' ? s.flushMs : EDIT_FLUSH_MS) - elapsed);
  s.started = true;
  s.due = at + delay;
  return delay;
}

/** Begin what waits, in order: the timed flush, then the close. */
function advance(s: Writer, at: number, out: Out) {
  if (s.call || s.gate === 'held' || s.doubt) return;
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

const stop = (s: Writer, chunks: Chunk[]): Intent => ({ op: 'stop', ts: s.ts!, chunks, ...(s.blocks ? { blocks: s.blocks } : {}) });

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
function landed(s: Writer, i: Extract<Input, { type: 'done' | 'failed' | 'unknown' }>, out: Out) {
  const c = s.call;
  if (!c) {
    if (i.type === 'unknown' && s.ts && s.mode === 'native' && s.settled === undefined) rewrite(s, out);
    return;
  }
  s.call = undefined;
  if (s.keep !== undefined && i.type === 'failed' && i.code === NOT_SENT) {
    // Never sent: what it carried is pending again, as far as the log holds it, and goes with the close.
    for (const id of c.real ?? []) s.real[taskKey(id)] = true;
    s.pending = [...(c.queued ?? []), ...s.pending];
    cut(s);
    return advance(s, i.at, out);
  }
  if (s.left) {
    if (c.op === 'delete') return;
    // A stop can be repeated until it is known to have taken; any other answer leaves only the stream to end.
    if (c.op === 'stop') return i.type === 'unknown' ? emit(s, out, { op: 'stop', ts: s.ts!, chunks: [] }, { ctx: 'restop' }) : settle(s, true, out);
    if ((c.op === 'start' || c.op === 'post') && i.type === 'done') s.ts = i.ts;
    return leave(s, out);
  }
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
        // Made before this state was kept, and held: it may show more than this has, so it is left as it is.
        if (i.earlier && s.doubt) return;
        s.doubt = undefined;
        return i.earlier ? rewrite(s, out) : flushed(s, c.ctx, true, i.at, out);
      }
      s.doubt = undefined;
      // Refused: this message is edited from here; what was taken shows in the render. The changes are carried
      // into it, so a refused post still has something to retry, even if no more text arrives.
      back();
      s.mode = 'edit';
      if (i.type === 'failed' && i.code && STREAMING_UNAVAILABLE.has(i.code)) out.streaming = false;
      if (!render(s, c.ctx, undefined, out)) flushed(s, c.ctx, true, i.at, out);
      return;
    case 'append':
      if (i.type === 'done') return flushed(s, c.ctx, true, i.at, out);
      if (i.type === 'unknown') return rewrite(s, out);
      // Typically the stream was closed on Slack's side. What was appended
      // before stays in that message; continue in a new one with only the
      // chunks that didn't land (replaying everything duplicated the turn).
      // Cards in them start fresh in the new message.
      s.ts = undefined;
      s.sent = {};
      s.ended = (i.code ?? i.message) === 'message_not_in_streaming_state';
      back();
      s.before = shown(s);
      if (!flush(s, c.ctx, out)) flushed(s, c.ctx, true, i.at, out);
      return;
    case 'post':
    case 'update':
      if (c.op === 'post' && i.type === 'done') {
        s.ts = i.ts;
        if (i.earlier && s.doubt) return; // as a start: left as it is
        s.doubt = undefined;
        if (i.earlier && render(s, c.ctx, c.ctx === 'final' ? s.blocks : undefined, out)) return;
      } else if (c.op === 'post') s.doubt = undefined;
      s.lastFlush = i.at;
      if (ok) s.shown = c.md;
      else {
        if (i.type === 'unknown') s.shown = undefined; // it may show either
        s.started = true; // even a refused opening card waits for the retry interval
        back();
      }
      if (c.ctx === 'restop') return settle(s, true, out);
      return c.ctx === 'final' ? settle(s, false, out) : flushed(s, c.ctx, ok, i.at, out);
    case 'stop':
      // It carries nothing, so it can be repeated; the message cannot be edited while the stream may still run.
      if (i.type === 'unknown' && (c.ctx === 'rewrite' || c.ctx === 'restop')) return emit(s, out, { op: 'stop', ts: s.ts!, chunks: [] }, c);
      // Ended by this stop or before it: either way the message can be written whole now.
      if (c.ctx === 'rewrite') return whole(s, i.at, out);
      if (c.ctx === 'restop') {
        if ((c.queued?.length || s.blocks) && render(s, 'restop', s.blocks, out)) return;
        return settle(s, true, out);
      }
      if (i.type === 'unknown') {
        s.mode = 'edit';
        return emit(s, out, { op: 'stop', ts: s.ts!, chunks: [] }, { ctx: 'restop', queued: c.queued });
      }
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

/** A message that is given up holds `keep` characters of text at most: the rest, not sent yet, is dropped. */
function cut(s: Writer) {
  const texts = s.items.filter((i): i is Extract<Item, { kind: 'text' }> => i.kind === 'text');
  let over = texts.reduce((n, i) => n + i.text.length, 0) - (s.keep ?? 0);
  if (!(over > 0)) return;
  let gone = 0;
  for (const c of [...s.pending].reverse()) {
    if (over <= 0) break;
    if (c.type === 'task') continue;
    const n = Math.min(over, c.text.length);
    c.text = c.text.slice(0, c.text.length - n);
    over -= n;
    gone += n;
  }
  s.pending = s.pending.filter((c) => c.type === 'task' || c.text);
  s.size -= gone;
  for (const i of [...texts].reverse()) {
    if (gone <= 0) break;
    const n = Math.min(gone, i.text.length);
    i.text = i.text.slice(0, i.text.length - n);
    gone -= n;
  }
  s.items = s.items.filter((i) => i.kind === 'task' || i.text);
}

/** The end of a message that is given up as it stands: a stream that may still run is stopped, and nothing is written. */
function leave(s: Writer, out: Out) {
  if (s.mode === 'native' && s.ts) emit(s, out, { op: 'stop', ts: s.ts, chunks: [] }, { ctx: 'restop' });
  else settle(s, false, out);
}

/**
 * What this has of a held message is what the log has: it is written whole. While the call that makes it is still
 * out, that call's answer does it (`earlier`).
 */
function sure(s: Writer, at: number, out: Out) {
  s.doubt = undefined;
  if (s.call) return;
  if (s.mode === 'native') rewrite(s, out);
  else whole(s, at, out);
}
/**
 * What the stream shows is in doubt, and text cannot be appended twice: end it, then write the message whole.
 * It is edited from here, as after a refused start.
 */
function rewrite(s: Writer, out: Out) {
  s.mode = 'edit';
  s.sent = {};
  emit(s, out, { op: 'stop', ts: s.ts!, chunks: [] }, { ctx: 'rewrite' });
}

function whole(s: Writer, at: number, out: Out) {
  s.flushing = false;
  if (s.closed) return close(s, out);
  if (!render(s, 'timed', undefined, out)) flushed(s, 'timed', true, at, out);
}

/** What of this writer is not pending: it stays in the message whose stream just ended. */
function shown(s: Writer): NonNullable<Writer['before']> {
  const next = new Set(s.pending.flatMap((c) => (c.type === 'task' && (!s.ended || s.real[taskKey(c.id)]) ? [c.id] : [])));
  const text = s.items.reduce((n, i) => n + (i.kind === 'text' ? i.text.length : 0), 0) - s.pending.reduce((n, c) => n + (c.type === 'task' ? 0 : c.text.length), 0);
  return { text, tasks: Object.fromEntries(s.items.flatMap((i) => (i.kind === 'task' && !next.has(i.task.id) ? [[taskKey(i.task.id), true as const]] : []))) };
}

/** The items the open message holds: all but those an earlier one shows. */
function here(s: Writer): Item[] {
  if (!s.before) return s.items;
  const { tasks } = s.before;
  let skip = s.before.text;
  return s.items.flatMap((i): Item[] => {
    if (i.kind === 'task') return tasks[taskKey(i.task.id)] ? [] : [i];
    const text = i.text.slice(skip);
    skip = Math.max(0, skip - i.text.length);
    return text ? [{ kind: 'text', text }] : [];
  });
}

/** The pending chunks, built now from each card's latest state. */
function take(s: Writer) {
  if (s.ended) s.pending = s.pending.filter((c) => c.type !== 'task' || s.real[taskKey(c.id)]);
  const queued = s.pending;
  s.pending = [];
  const real = queued.flatMap((c) => (c.type === 'task' && s.real[taskKey(c.id)] ? (delete s.real[taskKey(c.id)], [c.id]) : []));
  return { queued, real, chunks: queued.flatMap((c): Chunk[] => (c.type === 'task' ? chunkOf(s, c.id) : [c])) };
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

const chunkOf = (s: Writer, id: string): Chunk[] => {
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
function render(s: Writer, ctx: Ctx, extra: Block[] | undefined, out: Out): boolean {
  const queued = s.pending;
  s.pending = [];
  const md = renderMarkdown(here(s)).slice(-11500);
  if (!extra?.length && (!md || (s.ts && md === s.shown))) return false;
  const blocks = [...(md ? [{ type: 'markdown', text: md } as Block] : []), ...(extra ?? [])];
  if (s.ts) emit(s, out, { op: 'update', ts: s.ts, blocks }, { ctx, queued, md });
  else emit(s, out, { op: 'post', blocks, placeholder: !extra?.length && s.items.every((i) => i.kind === 'task' && isOpening(s, i.task.id)) }, { ctx, queued, md });
  return true;
}
