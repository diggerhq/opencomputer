// The Computer DO's computer-API telemetry (work 084 instrumentation; the contract is
// /tmp/build084/instrumentation-catalog.md, "blue and edge"). ComputerSessionsApi and
// ComputerKeys call one-line hooks here; this class keeps the event shapes out of them.
//
// Dumb dump (2026-10-26): one event per real unit of work, Tinybird aggregates. For live text the unit
// is a turn, with frame counts since the last wake.
//
//   sessionlog.append    per journal batch appended to a SessionLog (Q2, Q3 commit lag)
//   sessionlog.recovery  per 4010 gap close, stale-epoch resend, recover-alarm decision,
//                        recovery, epoch send and tail-read retry (Q6)
//   computer.unavailable per outage: the first 503 computer_unavailable → the host's hello (Q4)
//   prepare.asked        per POST /prepare: whether the host was asked, or the machine woken (work 184)
//   ticket.minted        per ticket request: minted or why not, and the time (Q5)
//   keys.synced, keys.revoked  per key write to KV and per revoke (Q9)
//
// Invariants:
// - One sessionlog.append per batch. A batch can also finish several turns of live text.
// - No hook throws, awaits or delays the work it measures: `emit` writes into the DO's open
//   telemetry batch (batch.ts: one POST per window, via `waitUntil`), and every hook catches its own failure.
// - Ids only (org, cs_, turn, key id); never content, a key's secret or hash, or a ticket.
// - State lasts only until eviction: the first 503 of an outage and counts for unfinished turns.

import type { AppendResult } from "../../session-log/contract.js";
import type { EventName } from "../../../telemetry/catalog.js";
import type { EventFields, Telemetry } from "../../../telemetry/emitter.js";

/** Hands `write` an emitter whose batch is sent later (the DO's open batch, through `waitUntil`). */
export type EmitTelemetry = (write: (t: Telemetry) => void) => void;

export type ApiSurface = "slack" | "api" | "cli";

/**
 * Whether a session row is a Slack thread: it came from Slack and has the thread's address. The one test of it:
 * the drain sends these rows to the host as `kind: "thread"`, and telemetry calls them `slack`. Not the origin
 * alone (a session an agent in Slack started has it, and no thread), and never the shape of the runner key,
 * which is the session id for new rows after design 029 W1.
 */
export function isSlackThread<R extends { originType: string | null; channelId: string | null; threadTs: string | null }>(row: R): row is R & { channelId: string; threadTs: string } {
  return row.originType === "slack" && !!row.channelId && !!row.threadTs;
}

/** A session's surface: `slack` for a Slack thread (`isSlackThread`), `cli` for one opc started, `api` for the rest. */
export function surfaceOfSession(row: { originType: string | null; channelId: string | null; threadTs: string | null }): ApiSurface {
  return isSlackThread(row) ? "slack" : row.originType === "opc" ? "cli" : "api";
}

/** The same answer from the spec the drain made of the row (`spec`: a thread exactly when `isSlackThread`), for a caller that holds it: no row read. */
export function surfaceOfSpec(session: { kind: string; origin?: { type: string } }): ApiSurface {
  return session.kind === "thread" ? "slack" : session.origin?.type === "opc" ? "cli" : "api";
}

const TURN_ENDINGS = new Set(["turn.completed", "turn.failed", "turn.cancelled"]);

/** The parts of a journal event the batch's event reads. */
export interface JournaledEvent {
  turnId: string | null;
  type: string;
  createdAt: string;
}

export interface JournaledBatch {
  sessionId: string;
  epoch: number;
  events: readonly JournaledEvent[];
  /** The DO → SessionLog `append` round trip, ms: sent as the frame came, so it holds the log's time for the batches ahead. */
  appendMs: number;
  /** The append answered → its answer taken (the answers of earlier batches are taken first), ms. */
  chainWaitMs?: number;
  /** Frame received → the append RPC sent, ms: 0 unless `JOURNAL_OUT_MOST` of the session were out, when it is the wait for its turn. */
  preMs?: number;
  /** The append answered → the row updated and the ack sent, ms. */
  postMs?: number;
  /** Frame received → ack sent; absent when not acked. */
  ackMs?: number;
  /** `Date.now()` when the append RPC was sent and when its answer came: with the log's two stamps, the round trip in three. */
  sentAt?: number;
  answeredAt?: number;
  /** Other sessions of this Computer with an append out when this one was sent. */
  sessionsOut?: number;
  result: AppendResult;
}

export type RecoveryKind = "journal_retired" | "journal_kept" | "gap_4010" | "stale_epoch" | "recover_alarm" | "session_recovered" | "epoch_sent" | "tail_retry";

export interface ApiTelemetryOptions {
  emit: EmitTelemetry;
  /** The session's surface (a row read); undefined for a session without a row. */
  surfaceOf: (sessionId: string) => ApiSurface | undefined;
  now?: () => number;
}

/**
 * What became of a `POST /prepare`: the host was asked; a parked machine is woken for it; `starting`: on its way up
 * already, asked at its hello; `asleep`: parked, and billing or a missing plan keeps it so; never set up; no person's.
 */
export type Prepared = "asked" | "waking" | "starting" | "asleep" | "not_set_up" | "not_member";

export class ApiTelemetry {
  private readonly now: () => number;
  /** When the current outage's first 503 computer_unavailable went. */
  private outageAt: number | null = null;

  constructor(private readonly o: ApiTelemetryOptions) {
    this.now = o.now ?? Date.now;
  }

  // Bound turns whose end was never heard. A mixed frame counts once for each turn in it.
  private readonly live = new Map<string, { published: number; skipped: number; watched: boolean }>();

  liveFrame(session: string, deltas: readonly { turnId: string | null }[], skipped: boolean) {
    const turns = new Set<string>();
    for (const delta of deltas) if (typeof delta?.turnId === "string" && delta.turnId) turns.add(delta.turnId);
    const counts = [];
    for (const turn of turns) {
      const key = session + "/" + turn;
      let count = this.live.get(key);
      if (!count) {
        if (this.live.size >= 1024) this.live.delete(this.live.keys().next().value!);
        this.live.set(key, (count = { published: 0, skipped: 0, watched: false }));
      }
      if (skipped) count.skipped++;
      else count.published++;
      counts.push(count);
    }
    return counts;
  }

  /**
   * One journal batch's append (Q2, Q3): `sessionlog.append`. Commit lag is the runner's
   * `createdAt` → now (after the SessionLog answered), so it carries the two clocks' skew.
   */
  journaled(batch: JournaledBatch): void {
    try {
      const now = this.now();
      const r = batch.result;
      const surface = this.o.surfaceOf(batch.sessionId);
      let lagMax = 0;
      let lagMin = Number.POSITIVE_INFINITY;
      let ended = false;
      const turns = new Set<string>();
      for (const e of batch.events) {
        if (e.turnId) turns.add(e.turnId);
        if (TURN_ENDINGS.has(e.type)) {
          ended = true;
          if (r.ok && e.turnId) {
            const key = batch.sessionId + "/" + e.turnId;
            const count = this.live.get(key);
            if (count) {
              this.live.delete(key);
              this.one("live.turn", { session_key: batch.sessionId, turn_id: e.turnId, ...(surface ? { surface } : {}), data: { ...count } });
            }
          }
        }
        const at = Date.parse(e.createdAt);
        if (Number.isFinite(at)) {
          lagMax = Math.max(lagMax, now - at);
          lagMin = Math.min(lagMin, now - at);
        }
      }
      const st = r.ok ? r.stats : undefined;
      const turnId = turns.size === 1 ? [...turns][0]! : undefined;
      this.one("sessionlog.append", {
        ...(surface ? { surface } : {}),
        session_key: batch.sessionId,
        ...(turnId ? { turn_id: turnId } : {}),
        duration_ms: Math.round(batch.appendMs),
        outcome: r.ok ? "completed" : "failed",
        ...(r.ok ? {} : { error_type: "unknown" as const, error_code: r.reason }),
        data: {
          epoch: batch.epoch,
          events: batch.events.length,
          turns: turns.size,
          ended,
          append_ms: Math.round(batch.appendMs),
          commit_lag_ms_max: Math.max(0, Math.round(lagMax)),
          commit_lag_ms_min: Number.isFinite(lagMin) ? Math.max(0, Math.round(lagMin)) : 0,
          ...(r.ok ? {} : { refused: r.reason }),
          ...ms("do_chain_wait_ms", batch.chainWaitMs),
          ...ms("do_pre_ms", batch.preMs),
          ...ms("do_post_ms", batch.postMs),
          ...ms("do_ack_ms", batch.ackMs),
          ...(batch.sessionsOut === undefined ? {} : { do_sessions_out: batch.sessionsOut }),
          ...ms("log_in_ms", at(st?.enteredAt) - at(batch.sentAt)),
          ...ms("log_queue_ms", at(st?.beganAt) - at(st?.enteredAt)),
          ...ms("log_out_ms", at(batch.answeredAt) - at(st?.beganAt)),
          ...(st
            ? {
                store_ms: Math.round(st.storeMs),
                rows: st.rows,
                dupes: st.dupes,
                mismatches: st.mismatches,
                bytes: st.bytes,
                spills_sync: st.syncSpills,
                spill_sync_bytes: st.syncSpillBytes,
                spill_sync_ms: Math.round(st.syncSpillMs),
                spills_due: st.spillsDue,
                refolded: st.refolded,
                refold_ms: Math.round(st.refoldMs),
                storage_bytes: st.storageBytes,
              }
            : {}),
        },
      });
    } catch {
      // Telemetry never fails the journal.
    }
  }

  // ---------------------------------------------------------------- rare events

  /** One recovery-path occurrence (Q6). */
  recovery(kind: RecoveryKind, fields: { sessionId?: string; reason?: string; ms?: number; ok?: boolean; data?: Record<string, number | boolean | string> } = {}): void {
    this.one("sessionlog.recovery", {
      ...(fields.sessionId ? { session_key: fields.sessionId, ...this.surface(fields.sessionId) } : {}),
      ...(fields.ms !== undefined ? { duration_ms: Math.round(fields.ms) } : {}),
      ...(fields.ok !== undefined ? { outcome: fields.ok ? "completed" : "failed" } : {}),
      data: { kind, ...(fields.reason ? { reason: fields.reason } : {}), ...fields.data },
    });
  }

  /** A 503 computer_unavailable: the first one opens an outage (each is also its request's `httpapi.request`). */
  unavailable(): void {
    if (this.outageAt === null) this.outageAt = this.now();
  }

  /** The host said hello: the outage (if any) ends with `computer.unavailable`. */
  hostBack(): void {
    const at = this.outageAt;
    if (at === null) return;
    this.outageAt = null;
    const wait = Math.max(0, Math.round(this.now() - at));
    this.one("computer.unavailable", { duration_ms: wait, data: { wait_ms: wait } });
  }

  /** One ticket request (Q5): minted, or the refusal's reason. */
  ticket(fields: { surface: ApiSurface; ms: number; result: string; sessions?: number; keyWritten?: boolean }): void {
    this.one("ticket.minted", {
      surface: fields.surface,
      duration_ms: Math.round(fields.ms),
      outcome: fields.result === "minted" ? "completed" : "failed",
      ...(fields.result === "minted" ? {} : { error_type: "unknown", error_code: errorCode(fields.result) }),
      data: { result: fields.result, ...(fields.sessions !== undefined ? { sessions: fields.sessions } : {}), ...(fields.keyWritten !== undefined ? { key_written: fields.keyWritten } : {}) },
    });
  }

  /** One `POST /prepare` (work 184): what became of it. */
  prepareAsked(subject: string, result: Prepared): void {
    this.one("prepare.asked", { surface: "app", ...(subject.startsWith("usr_") ? { person_id: subject } : {}), data: { result } });
  }

  /** One key written to KV (Q9). `trigger`: sync (the dashboard) | observe (a request) | ensure (a ticket) | rewrite (a new tunnel). */
  keySynced(fields: { keyId: string; trigger: "sync" | "observe" | "ensure" | "rewrite"; ms: number; ok: boolean; kvWrites: number }): void {
    this.one("keys.synced", {
      duration_ms: Math.round(fields.ms),
      outcome: fields.ok ? "completed" : "failed",
      ...(fields.ok ? {} : { error_type: "unknown" }),
      data: { key_id: fields.keyId, trigger: fields.trigger, ok: fields.ok, kv_writes: fields.kvWrites },
    });
  }

  /** One revoke (Q9): `known` the computer had the key; `host_told` the host was sent `revoked`. */
  keyRevoked(fields: { keyId: string; ms: number; known: boolean; hostTold: boolean; ok: boolean }): void {
    this.one("keys.revoked", {
      duration_ms: Math.round(fields.ms),
      outcome: fields.ok ? "completed" : "failed",
      ...(fields.ok ? {} : { error_type: "unknown" }),
      data: { key_id: fields.keyId, known: fields.known, host_told: fields.hostTold },
    });
  }

  private surface(sessionId: string): { surface?: ApiSurface } {
    try {
      const surface = this.o.surfaceOf(sessionId);
      return surface ? { surface } : {};
    } catch {
      return {};
    }
  }

  private one<N extends EventName>(name: N, fields: EventFields<N>): void {
    try {
      this.o.emit((t) => t.emit(name, fields));
    } catch {
      // Never into the DO.
    }
  }
}

/** A stamp, or NaN when it was not taken: a span with one end missing is left out by `ms`. */
function at(stamp: number | undefined): number {
  return stamp === undefined ? Number.NaN : stamp;
}

/** A duration field, whole ms, when measured. */
function ms(name: string, value: number | undefined): Record<string, number> {
  return value === undefined || !Number.isFinite(value) ? {} : { [name]: Math.max(0, Math.round(value)) };
}

/** An API error code as the validator takes it (`[a-z][a-z0-9_.]*`); anything else is `other`. */
function errorCode(code: string): string {
  return /^[a-z][a-z0-9_.]{0,63}$/.test(code) ? code : "other";
}
