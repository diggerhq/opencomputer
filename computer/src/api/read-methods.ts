// The writer's side of `Writer.call` that both writers share (work 084): the
// dispatch (decode strictly, check the session, route), every read answered
// from the log (`sessions.get`, `turns.get`, `asks.list`, `asks.get`,
// `subagents.list`, `subagents.get`, `events.list`, with `minSeq`), and idempotency for writes.
//
// Invariants:
// - `call` never throws: a bad method or params is `invalid_request` naming
//   the field, another session's id is `session_not_found`, a throw is
//   `internal`.
// - Idempotency: one key per (member, operation); the record is
//   sha256(member|op|key) and a hash of the normalised params, written to the
//   journal after the write succeeded (24 h). A repeat with the same params
//   gets the first result with the objects in it re-read from the fold (the
//   current state) and `duplicate: true` where the result has that field; a
//   different body is `409 idempotency_conflict`; a concurrent repeat waits for
//   the first. Errors are not recorded: a retry of a failed write runs again.
// - The request hashed is the params and the Slack message or press the gateway
//   says the input is (`ctx.input`), under `slack`, where the release before
//   protocol 9 had it in the params: one hash on both sides of that release, so
//   a message, a command or a press taken on one and redelivered to the other
//   (its answer lost as the host changed release) is the same request.
// - A `turns.send` naming a turn already in the log answers that turn,
//   `duplicate: true`, with or without a key: the log, not the idempotency
//   record, says a turn was taken, so a redelivery after a crash (or onto a
//   disk rebuilt from SessionLog) is not a second message.

import { createHash } from 'node:crypto';
import { requestHash } from '../../contracts/host/request.js';
import type { ApiInput9 } from '../../contracts/host/input.js';
import type { JournalEvent } from '../protocol.js';
import { decodeParams, isMethod, type Method, type ParamsOf, WRITER_METHODS, WRITES } from './schema-methods.js';
import type { IdemRecord } from './journal.js';
import type { Turn } from './schema-objects.js';
import type { SessionLog } from './session-log.js';
import { loadResult } from './subagent-results.js';
import { Schema } from 'effect';
import { EVENT_DATA } from './schema-events.js';
import { apiError, type CallContext, type CallOutcome, RECORD_METHOD, RECORDABLE } from './writer.js';
import { type CursorKind, decodeCursor, encodeCursor } from './list-cursor.js';

/** A write's implementation, given decoded params. */
export type WriteHandler<M extends Method = Method> = (params: ParamsOf<M>, ctx: CallContext) => Promise<CallOutcome> | CallOutcome;
export type WriteHandlers = { [M in Method]?: WriteHandler<M> };

const MIN_SEQ_WAIT_MS = 2000;

const ok = (result: unknown): CallOutcome => ({ result });
const fail = (code: string, message: string, status: number, extra: Record<string, unknown> = {}): CallOutcome => ({
  error: apiError(code, message, status, { retryable: status >= 500 || status === 429, ...extra }),
});

/** `Writer.call` for the session of `log`: reads from the log, writes through `writes`; `recorded`: told of each event `host.record` appended. */
export function dispatch(
  log: SessionLog,
  writes: WriteHandlers,
  recorded?: (e: JournalEvent) => void,
): (method: string, params: unknown, ctx: CallContext) => Promise<CallOutcome> {
  return async (method, params, ctx) => {
    if (method === RECORD_METHOD) {
      const p = (params ?? {}) as Record<string, unknown>;
      // The same session may have two writers projecting into different threads. Their call counters start alike.
      const surface = (p.data as { surfaceId?: string } | undefined)?.surfaceId;
      const scope = p.type === 'delivery.failed' && ctx.idempotencyKey ? { ...ctx, idempotencyKey: JSON.stringify([p.type, surface, ctx.idempotencyKey]) } : ctx;
      return idempotent(log, method, p, scope, async (done) => record(log, params, ctx, recorded, done)).catch((e) => fail('internal', (e as Error).message ?? String(e), 500));
    }
    if (!isMethod(method) || !WRITER_METHODS.has(method)) return fail('invalid_request', `unknown method ${method}`, 400, { field: 'method' });
    const p = decodeParams(method, params);
    if (!p.ok) return fail('invalid_request', p.message, 400, { field: p.field });
    const v = p.value as ParamsOf<Method> & { sessionId?: string; idempotencyKey?: string };
    if (v.sessionId !== log.sessionId) return fail('session_not_found', `no session ${v.sessionId} here`, 404);
    try {
      if (!WRITES.has(method)) return await readCall(log, method, v);
      const handler = writes[method] as WriteHandler | undefined;
      if (!handler) return fail('feature_unavailable', `${method} is not available on this writer`, 409, { feature: method });
      const run = async () => repeat(log, method, v) ?? handler(v, ctx);
      const key = ctx.idempotencyKey ?? v.idempotencyKey;
      return key ? await idempotent(log, method, v, { ...ctx, idempotencyKey: key }, run) : await run();
    } catch (e) {
      return fail('internal', (e as Error).message ?? String(e), 500);
    }
  };
}

/**
 * A `turns.send` naming a turn the log already has, or a steer it already took (the cloud redelivering an inbox entry
 * after a crash lost the idempotency record, or a rebuilt disk never had it): that turn, as a duplicate, not a second message.
 */
function repeat(log: SessionLog, method: Method, v: ParamsOf<Method>): CallOutcome | undefined {
  const id = method === 'turns.send' ? (v as ParamsOf<'turns.send'>).turnId : undefined;
  if (!id) return undefined;
  const steered = log.fold.steered(id);
  if (steered) return ok({ turn: log.fold.turn(steered), delivery: 'steered', duplicate: true, seq: log.lastSeq });
  const turn = log.fold.turn(id);
  return turn && ok({ turn, delivery: turn.status === 'queued' ? 'queued' : 'started', duplicate: true, seq: log.lastSeq });
}

/** `host.record`: append one of RECORDABLE with its data decoded strictly, as `ctx.actor`; answers `{seq}`. */
function record(log: SessionLog, params: unknown, ctx: CallContext, recorded?: (e: JournalEvent) => void, done?: Done): CallOutcome {
  const p = (params ?? {}) as { sessionId?: unknown; type?: unknown; data?: unknown };
  if (p.sessionId !== log.sessionId) return fail('session_not_found', `no session ${String(p.sessionId)} here`, 404);
  const type = RECORDABLE.find((t) => t === p.type);
  if (!type) return fail('invalid_request', `cannot record ${String(p.type)}`, 400, { field: 'type' });
  let data: unknown;
  try {
    data = Schema.decodeUnknownSync(EVENT_DATA[type] as Schema.Codec<unknown>)(p.data, { onExcessProperty: 'error' });
  } catch (e) {
    return fail('invalid_request', (e as Error).message ?? String(e), 400, { field: 'data' });
  }
  const e = log.append(type, data, { actor: ctx.actor, once: done && ((e) => done({ seq: e.seq }, e.seq)) });
  recorded?.(e);
  return ok({ seq: e.seq });
}

// ---------------------------------------------------------------- reads

/** Wait (≤ 2 s) until the log has `minSeq`; an error outcome when it does not. */
async function reach(log: SessionLog, minSeq: number | undefined): Promise<CallOutcome | undefined> {
  if (minSeq === undefined || minSeq <= log.lastSeq) return undefined;
  if (await log.waitFor(() => log.lastSeq >= minSeq, MIN_SEQ_WAIT_MS)) return undefined;
  return fail('unavailable', `the log has not reached seq ${minSeq}`, 503, { retryAfterMs: 500 });
}

const typeFilter = (types: string | undefined): ((t: string) => boolean) => {
  if (!types) return () => true;
  const wanted = types.split(',').map((s) => s.trim()).filter(Boolean);
  return (t) => wanted.some((w) => (w.endsWith('*') ? t.startsWith(w.slice(0, -1)) : t === w));
};

/**
 * Newest first, `limit` (default 20) below the cursor's seq. Cursors are blue's (list-cursor.ts): bound to the list and
 * its `filter`, so a cursor from HTTP continues here and the reverse, and another filter set is `invalid_cursor`.
 */
function page<T extends { id: string }>(name: string, kind: CursorKind, filter: string, newestFirst: T[], seqOf: (id: string) => number, cursor: string | undefined, limit = 20): CallOutcome {
  let items = newestFirst;
  if (cursor !== undefined) {
    const before = decodeCursor(kind, cursor, filter);
    if (before === null) return fail('invalid_cursor', 'cursor is not from this listing.', 400, { field: 'cursor' });
    items = items.filter((x) => seqOf(x.id) < before);
  }
  const out = items.slice(0, limit);
  return ok({ [name]: out, nextCursor: items.length > limit ? encodeCursor(kind, seqOf(out[out.length - 1].id), filter) : null });
}

/** A read method, answered from the log. */
export async function readCall(log: SessionLog, method: Method, params: Record<string, unknown>): Promise<CallOutcome> {
  const fold = log.fold;
  switch (method) {
    case 'sessions.get': {
      const p = params as ParamsOf<'sessions.get'>;
      return (await reach(log, p.minSeq)) ?? ok({ session: fold.session() });
    }
    case 'turns.get': {
      const p = params as ParamsOf<'turns.get'>;
      const late = await reach(log, p.minSeq);
      if (late) return late;
      const first = fold.turn(p.turnId);
      if (!first) return fail('turn_not_found', `no turn ${p.turnId}`, 404);
      return ok({ turn: first });
    }
    case 'asks.get': {
      const p = params as ParamsOf<'asks.get'>;
      const ask = fold.ask(p.askId);
      return ask ? ok({ ask }) : fail('ask_not_found', `no ask ${p.askId}`, 404);
    }
    case 'asks.list': {
      const p = params as ParamsOf<'asks.list'>;
      const status = p.status ?? 'open';
      const all = fold.asks().filter((a) => status === 'all' || status.split(',').includes(a.status));
      return page('asks', 'a', status, all.reverse(), (id) => fold.seqOf(id), p.cursor, p.limit);
    }
    case 'subagents.get': {
      const p = params as ParamsOf<'subagents.get'>;
      const subagent = fold.subagent(p.subagentId);
      if (!subagent) return fail('subagent_not_found', `no subagent ${p.subagentId}`, 404);
      const whole = subagent.resultTruncated ? loadResult(log.journal.file, subagent.id) : undefined;
      return ok({ subagent: whole === undefined ? subagent : { ...subagent, result: whole, resultTruncated: false } });
    }
    case 'subagents.list': {
      const p = params as ParamsOf<'subagents.list'>;
      const status = p.status === 'all' ? 'all' : 'running';
      const all = status === 'all' ? fold.subagents() : fold.runningSubagents();
      return page('subagents', 's', status, all.reverse(), (id) => fold.seqOf(id), p.cursor, p.limit);
    }
    case 'events.list':
      return eventsList(log, params as ParamsOf<'events.list'>);
    default:
      return fail('invalid_request', `${method} is not a read`, 400, { field: 'method' });
  }
}

async function eventsList(log: SessionLog, p: ParamsOf<'events.list'>): Promise<CallOutcome> {
  if (p.tailTurns !== undefined && p.after !== undefined) return fail('invalid_request', 'tailTurns cannot be combined with after', 400, { field: 'tailTurns' });
  const limit = p.limit ?? 100;
  let after = p.after ?? 0;
  let earlierTurns: Turn[] | null = null;
  if (p.tailTurns !== undefined) {
    after = log.journal.tailTurnsAfter(p.tailTurns);
    earlierTurns = log.earlierTurns(p.tailTurns);
  }
  const want = typeFilter(p.types);
  const events: JournalEvent[] = [];
  let scanned = after;
  // Filters leave gaps; page through the log until the page is full or the log ends.
  while (events.length < limit && scanned < log.lastSeq) {
    const batch = log.hub.since(scanned, 500);
    if (!batch.length) {
      scanned = log.lastSeq; // the rest is not on file (a new epoch past the local tail)
      break;
    }
    for (const e of batch) {
      scanned = e.seq;
      if ((!p.turnId || e.turnId === p.turnId) && want(e.type)) {
        events.push(e);
        if (events.length >= limit) break;
      }
    }
  }
  const lastSeq = log.lastSeq;
  // The scan stops at a full page (its last event) or at the log's end, so the last event's seq is the next `after`.
  return ok({ events, earlierTurns, lastSeq, hasMore: scanned < lastSeq });
}

// ---------------------------------------------------------------- idempotency

const inflight = new WeakMap<SessionLog, Map<string, Promise<CallOutcome>>>();

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

function bodyHash(method: string, params: Record<string, unknown>, input: unknown): string {
  const i = input as ApiInput9 | undefined;
  if (i?.as === 'typed' && method === 'turns.send' && i.requestHash) return i.requestHash;
  const slack = i?.as === 'slack-turn' ? i.turn : i?.as === 'slack-press' ? i.press
    : i?.as === 'typed' && i.input.kind === 'answer' ? { userId: i.input.sender.id, value: i.input.value } : undefined;
  return requestHash(method, params, slack);
}

/** The stored result as of now: its turn, ask or session re-read from the fold. */
function current(log: SessionLog, result: unknown): unknown {
  if (!result || typeof result !== 'object') return result;
  const r = { ...(result as Record<string, unknown>) };
  const id = (x: unknown) => (x && typeof x === 'object' ? (x as { id?: string }).id : undefined);
  const tid = id(r.turn);
  if (tid) r.turn = log.fold.turn(tid) ?? r.turn;
  const aid = id(r.ask);
  if (aid) r.ask = log.fold.ask(aid) ?? r.ask;
  if (r.session) r.session = log.fold.session();
  if ('duplicate' in r) r.duplicate = true;
  return r;
}

/** The record that a call was answered with `result`. */
type Done = (result: unknown, seq: number) => Omit<IdemRecord, 'at'>;

/** Run `run` once per (member, method, key); see the header. A `run` that writes one event may write `done` with it; else it is written after. */
export async function idempotent(
  log: SessionLog,
  method: string,
  params: Record<string, unknown>,
  ctx: CallContext,
  run: (done?: Done) => Promise<CallOutcome>,
): Promise<CallOutcome> {
  const key = ctx.idempotencyKey;
  if (!key) return run();
  const id = sha256(`${ctx.member}|${method}|${key}`);
  const hash = bodyHash(method, params, ctx.input);
  let mine = inflight.get(log);
  if (!mine) inflight.set(log, (mine = new Map()));
  const pending = mine.get(id);
  if (pending) await pending.catch(() => undefined);
  const seen = log.journal.idemGet(id);
  if (seen) {
    if (seen.hash !== hash) return fail('idempotency_conflict', 'this idempotency key was used for a different request', 409);
    return ok(current(log, seen.result));
  }
  const done: Done = (result, seq) => ({ id, op: method, hash, result, seq });
  const p = run(done);
  mine.set(id, p);
  try {
    const out = await p;
    if (!out.error && !log.journal.idemGet(id)) log.journal.idemPut(done(out.result, log.lastSeq));
    return out;
  } finally {
    if (mine.get(id) === p) mine.delete(id);
  }
}
