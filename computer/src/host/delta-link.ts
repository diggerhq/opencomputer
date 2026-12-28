// The deltas of watched sessions, up the gateway link (work 118, sections 36.3
// and 40.5): what the mirror's subscription hears of open blocks, merged per
// block and sent as `delta` frames with each delta's `offset`, while someone
// watches.
//
// Invariants:
// - A watch is a lease: `watch(sessionId, until)` lets the session's deltas go
//   until `until`, and nothing renews it here. Unwatched, nothing is sent.
// - The first text after a quiet window goes at once. Space subsequent
//   text frames by mergeMs. A state-only frame never delays the first text.
// - Never acknowledged, never resent, never ahead of the journal: a flush that
//   finds the socket holding more than `holdBytes` (the journal's holding
//   mark) drops what it had, as does a closed link.
// - `offset` is the length of the block's text before the delta, counted from
//   every delta heard, sent or not; so a reader that missed some (a drop, a
//   watch that began mid-block) sees an offset it does not hold and asks with
//   `block`, answered by the block so far at `offset: 0`, marked `whole`.
// - A delta that begins its block here (`offset: 0`) is `whole`: after the
//   mirror subscribes again, the writer's catch-up (the text so far) replaces a
//   reader's copy instead of extending it.
// - A block is kept from its first delta to its completed event (or its
//   turn's end, for text), and at most `keepBytes` of text: past that the
//   count goes on, and `block` has nothing to answer with.
// - Everything held of a session is one writer's, under the epoch it attached
//   at (`attach`): a new subscription drops it, unsent text included
//   (`reset`), so no text goes up under an epoch it was not written in.
// - Each delta's dependency is kept (`afterSeq`: the last event the mirror had
//   from the writer when the delta came). A writer sends a delta only once its
//   subscriber has every event before it, on one ordered stream (api/hub.ts),
//   so that is the writer's own position. Merged deltas take the highest.
// - Blocks are kept whether or not anyone watches, so `openBlocks` answers all
//   of them without the runner. A block past `keepBytes`, and any tool's
//   output (a catch-up has only its last 4 KiB), is never called whole.
// - A delta without `text` is the latest state under its key (api/hub.ts): it
//   goes up as it is, `whole`, and the next one, or the first text, replaces it.
// - `subagent.progress` is not a block's text and never comes here
//   (api-bridge.ts sends it as `subagent-progress`).

import { blockKey, ClosedBlocks, ENDS_TURN, endsWithTurn, retiresBlock, textOf } from '../api/hub.js';
import type { HostDelta, OpenBlock } from '../gateway-protocol.js';
import type { JournalDelta, JournalEvent } from '../protocol.js';

// The runner streams about 38 deltas/s. Pass that through without a wait,
// but cap bursts of text at 100 frames/s (design 029, S4).
export const MERGE_MS = 10;
/** A block's text kept for `block` (the block so far). */
export const KEEP_BYTES = 2 ** 20;

export interface DeltaFrame {
  t: 'delta';
  sessionId: string;
  epoch: number;
  deltas: HostDelta[];
}

/** Every block open after event `afterSeq` of `epoch`; none is an answer too. `unavailable`: no writer is followed, or its replay has not reached the present. */
export type OpenBlocks = { epoch: number; afterSeq: number; blocks: OpenBlock[] } | 'unavailable';

export interface DeltaLinkDeps {
  /** Send on the gateway socket; false when it is not open. */
  send(m: DeltaFrame): boolean;
  /** The gateway socket's unwritten bytes. */
  buffered(): number;
  holdBytes: number;
  mergeMs?: number;
  keepBytes?: number;
  now?: () => number;
}

interface Block {
  /** The block's first delta: its type, turn and ids; a state, whole. */
  first: JournalDelta;
  /** Its text so far; undefined once past `keepBytes`. */
  text: string | undefined;
  length: number;
  /** The last event before its latest text. */
  afterSeq: number;
  /** What the next frame carries of it. */
  pending?: { offset: number; text: string; at?: number };
}

interface Watched {
  until: number;
  /** The followed writer: its epoch, and its last seq when it was attached. Undefined: none is. */
  writer?: { epoch: number; lastSeq: number };
  blocks: Map<string, Block>;
  /** Last text frame flushed, including a drop. */
  lastText: number;
  closed: ClosedBlocks;
  timer?: NodeJS.Timeout;
}

const isOutput = (b: Block) => b.first.type === 'tool.delta';
/** The block's data with `text` as its text; a state has none. */
const dataOf = (b: Block, text: string) => textOf(b.first) === undefined ? (b.first.data as Record<string, unknown>) : { ...(b.first.data as object), text };

export function deltaLink(d: DeltaLinkDeps) {
  const mergeMs = d.mergeMs ?? MERGE_MS;
  const keepBytes = d.keepBytes ?? KEEP_BYTES;
  const now = d.now ?? Date.now;
  const sessions = new Map<string, Watched>();

  const of = (sessionId: string): Watched => {
    let s = sessions.get(sessionId);
    if (!s) sessions.set(sessionId, (s = { until: 0, blocks: new Map(), closed: new ClosedBlocks(), lastText: -Infinity }));
    return s;
  };

  // `at` is the oldest of the merged deltas' (none on a block so far); `h`, when it went up (design 022, 8.2).
  const frame = (b: Block, offset: number, text: string, at?: number): HostDelta => {
    const { at: _first, ...first } = b.first;
    return {
      ...first,
      data: dataOf(b, text),
      offset,
      afterSeq: b.afterSeq,
      ...(offset === 0 && !isOutput(b) ? { whole: true as const } : {}),
      ...(at !== undefined ? { at, hops: { h: now() } } : {}),
    };
  };

  function cancelIfIdle(s: Watched) {
    if (!s.timer) return;
    for (const b of s.blocks.values()) if (b.pending) return;
    clearTimeout(s.timer);
    s.timer = undefined;
  }

  function flush(sessionId: string) {
    const s = sessions.get(sessionId);
    if (!s) return;
    clearTimeout(s.timer);
    s.timer = undefined;
    const deltas: HostDelta[] = [];
    const at = now();
    for (const b of s.blocks.values()) {
      if (!b.pending) continue;
      if (b.pending.text) s.lastText = at;
      deltas.push(frame(b, b.pending.offset, b.pending.text, b.pending.at));
      b.pending = undefined;
    }
    if (!deltas.length || !s.writer || at >= s.until || d.buffered() > d.holdBytes) return; // dropped
    d.send({ t: 'delta', sessionId, epoch: s.writer.epoch, deltas });
  }

  return {
    /** Someone watches the session until `until`. */
    watch(sessionId: string, until: number) {
      of(sessionId).until = until;
    },

    /** The mirror follows the session's writer, attached at `epoch` with its log at `lastSeq`: the deltas from here are its. */
    attach(sessionId: string, writer: { epoch: number; lastSeq: number }) {
      of(sessionId).writer = { epoch: writer.epoch, lastSeq: writer.lastSeq };
    },

    /** A delta the mirror heard from the attached writer, after its event `afterSeq`. */
    delta(sessionId: string, delta: JournalDelta, afterSeq: number) {
      const key = blockKey(delta);
      if (!key) return;
      const s = sessions.get(sessionId);
      if (!s?.writer || s.closed.rejects(key, delta)) return;
      if (delta.type === 'model.responding') s.blocks.delete('compacting');
      let b = s.blocks.get(key);
      const more = textOf(delta);
      if (!b || textOf(b.first) === undefined || more === undefined) {
        if (b) s.blocks.delete(key); // what replaces a state goes after what the state came before
        s.blocks.set(key, (b = { first: delta, text: '', length: 0, afterSeq }));
      }
      const text = more ?? '';
      b.afterSeq = Math.max(b.afterSeq, afterSeq);
      const offset = b.length;
      b.length += text.length;
      if (b.text !== undefined) b.text = b.text.length + text.length > keepBytes ? undefined : b.text + text;
      const at = now();
      if (at >= s.until) return void (b.pending = undefined);
      if (b.pending) {
        b.pending.text += text;
        if (delta.at !== undefined) b.pending.at = Math.min(delta.at, b.pending.at ?? delta.at);
      } else b.pending = { offset, text, ...(delta.at !== undefined ? { at: delta.at } : {}) };
      const wait = Math.min(s.lastText + mergeMs - at, mergeMs);
      if (text && wait <= 0) return flush(sessionId);
      if (s.timer) return;
      s.timer = setTimeout(() => flush(sessionId), wait > 0 ? wait : mergeMs);
      s.timer.unref?.();
    },

    /** An event of the session: a completed block (and a turn's text blocks, at its end) is forgotten, its unsent deltas with it. */
    event(sessionId: string, e: JournalEvent) {
      const s = sessions.get(sessionId);
      if (!s) return;
      if (retiresBlock(e)) {
        const k = blockKey(e);
        if (k) {
          s.blocks.delete(k);
          s.closed.retire(k, e.type);
        }
      } else if (ENDS_TURN.has(e.type)) {
        for (const [k, b] of s.blocks) {
          if (!endsWithTurn(e, b.first)) continue;
          s.blocks.delete(k);
          s.closed.retire(k, e.type);
        }
      } else return;
      cancelIfIdle(s);
    },

    /** `block`: the block so far, at once, to every watcher. Nothing for a block that is closed, unknown, too long to keep or a tool's. */
    block(sessionId: string, blockId: string) {
      const s = sessions.get(sessionId);
      const b = s && (s.blocks.get(`m:${blockId}`) ?? s.blocks.get(`r:${blockId}`));
      if (!s?.writer || !b || b.text === undefined || now() >= s.until) return;
      b.pending = undefined;
      cancelIfIdle(s);
      if (d.buffered() > d.holdBytes) return;
      d.send({ t: 'delta', sessionId, epoch: s.writer.epoch, deltas: [frame(b, 0, b.text)] });
    },

    /**
     * Every open block so far, for a reader that knows none of them; `received` is the last event the mirror has.
     * Text not yet sent is in it and still goes to the watchers. A writer's catch-up follows its replay at once:
     * a reader answered between the two gets it as `whole` deltas, so it must watch before it asks.
     */
    openBlocks(sessionId: string, received: number): OpenBlocks {
      const s = sessions.get(sessionId);
      if (!s?.writer || received < s.writer.lastSeq) return 'unavailable';
      const blocks = [...s.blocks.values()].flatMap((b): OpenBlock[] => {
        if (!b.first.turnId) return []; // of no turn: its completed event says it
        const text = b.text ?? '';
        return [{ type: b.first.type, turnId: b.first.turnId, data: dataOf(b, text), offset: b.length - text.length, whole: b.text !== undefined && !isOutput(b) }];
      });
      return { epoch: s.writer.epoch, afterSeq: received, blocks };
    },

    /** The mirror subscribes to a writer again: what is held, unsent text too, was the last one's; the new one's catch-up says each open block so far. */
    reset(sessionId: string) {
      const s = sessions.get(sessionId);
      if (!s) return;
      clearTimeout(s.timer);
      s.timer = undefined;
      s.lastText = -Infinity;
      s.writer = undefined;
      s.blocks.clear();
      s.closed = new ClosedBlocks();
    },

    /** The session has no writer any more. */
    forget(sessionId: string) {
      clearTimeout(sessions.get(sessionId)?.timer);
      sessions.delete(sessionId);
    },

    stop() {
      for (const s of sessions.values()) clearTimeout(s.timer);
      sessions.clear();
    },
  };
}

export type DeltaLink = ReturnType<typeof deltaLink>;
