// The telemetry emitter (work 054, "Pipeline"): one per process (runner,
// host) or per invocation (gateway). `emit`, `start`/`end` and `turn` are
// synchronous: validate, stamp, push into a bounded buffer. `flush` hands the
// buffer to `send`, which is the only thing that differs between processes
// (a socket write, a disk spool, an HTTP POST).
//
// Invariants: no public function throws or rejects, whatever `send`, `now`
// or `mono` do; telemetry never fails the work it measures. Every record that
// does not leave is counted by reason and reported as `telemetry.dropped` on
// the next flush; a refused one also names its event and the field that
// refused it, so a silent loss points at its emitter. Without `send` the emitter validates and discards, so tests
// exercise the boundary with telemetry off.

import type { DataOf, EventName, ServiceName } from './catalog.js';
import {
  type DropReason,
  type Dimensions,
  type ErrorType,
  type Outcome,
  SCHEMA_VERSION,
  type TelemetryEvent,
  type TurnInput,
  type TurnRow,
  tbTime,
  uuidv7,
} from './envelope.js';
import { checkEvent, checkTurn, refusal } from './validate.js';

export interface Batch {
  events: TelemetryEvent[];
  turns: TurnRow[];
}

export interface TelemetryOptions {
  service: ServiceName;
  version: string;
  region: string;
  /** Where batches go. Absent: validate and discard (telemetry off). */
  send?: (batch: Batch) => void | Promise<void>;
  /** Wall clock, ms since epoch. */
  now?: () => number;
  /** Monotonic clock, ms, for span durations. */
  mono?: () => number;
  /** Fields stamped on every event unless the call sets them (host_id, substrate, …). */
  base?: Dimensions;
  synthetic?: boolean;
  /** Records held before the oldest is dropped (`buffer_full`). */
  maxBuffer?: number;
}

/** What a call may set beside the stamped fields. */
export interface EventFields<N extends EventName> extends Dimensions {
  duration_ms?: number;
  outcome?: Outcome;
  error_type?: ErrorType;
  error_code?: string;
  tool_call_id?: string;
  tool_name?: string;
  capability?: TelemetryEvent['capability'];
  synthetic?: boolean;
  data?: DataOf<N>;
}

export interface Span<N extends EventName> {
  /** Emit the event with `duration_ms` since `start`. A second call is ignored. */
  end(more?: EventFields<N>): void;
}

export interface Telemetry {
  /** `at`: when it happened, epoch ms, for an event reported after the fact (an opc event; the clock check still applies); default now. */
  emit<N extends EventName>(name: N, fields?: EventFields<N>, at?: number): void;
  start<N extends EventName>(name: N, fields?: EventFields<N>): Span<N>;
  /**
   * Legacy: the `calvin_turns` row runners wrote before calvin#49. Turns are now
   * derived from events in SQL (telemetry/tinybird `turns`); no process calls this.
   * Remove with the datasource once no runner older than #49 is left.
   */
  turn(row: TurnInput): void;
  /** Wait (at most `waitMs`) for open spans, then send everything buffered. Never rejects. */
  flush(waitMs?: number): Promise<void>;
  /** Records waiting to be sent. */
  readonly buffered: number;
  /** Records dropped since start, by reason. */
  readonly dropped: Readonly<Partial<Record<DropReason, number>>>;
}

/** A refused record's event and field (`refusal`). */
export type Refused = { event: string; field: string };

/** Drops not yet reported, one `telemetry.dropped` per reason, event and field. */
export class Drops {
  private readonly m = new Map<string, { reason: DropReason; count: number } & Partial<Refused>>();
  /** At most this many kinds are told apart between flushes; past that a refusal counts on its reason's row alone, so one bad batch cannot crowd out the events it would be reported with, and counts stay exact. */
  static readonly KINDS = 16;
  add(reason: DropReason, n: number, what?: Refused) {
    if (n <= 0) return;
    let k = what ? `${reason} ${what.event} ${what.field}` : reason;
    if (what && !this.m.has(k) && this.m.size >= Drops.KINDS) (k = reason), (what = undefined);
    const e = this.m.get(k);
    if (e) e.count += n;
    else this.m.set(k, { reason, count: n, ...what });
  }
  /** Everything pending, as `telemetry.dropped` data; empties it. */
  take() {
    const out = [...this.m.values()];
    this.m.clear();
    return out;
  }
}

const safe = <T>(f: () => T, fallback: T): T => {
  try {
    return f();
  } catch {
    return fallback;
  }
};

export function createTelemetry(o: TelemetryOptions): Telemetry {
  const now = () => safe(o.now ?? Date.now, Date.now());
  const mono = () => safe(o.mono ?? (() => performance.now()), 0);
  const max = o.maxBuffer ?? 2000;
  let events: TelemetryEvent[] = [];
  let turns: TurnRow[] = [];
  const dropped: Partial<Record<DropReason, number>> = {};
  const pending = new Drops();
  let open = 0;
  let opened: (() => void)[] = [];

  const drop = (reason: DropReason, n = 1, what?: Refused) => {
    dropped[reason] = (dropped[reason] ?? 0) + n;
    pending.add(reason, n, what);
  };
  const room = () => {
    while (events.length + turns.length >= max) {
      if (events.length) events.shift();
      else turns.shift();
      drop('buffer_full');
    }
  };

  const build = <N extends EventName>(name: N, f: EventFields<N> | undefined, at: number) => ({
    ...o.base,
    ...f,
    schema_version: SCHEMA_VERSION,
    event_id: uuidv7(at),
    event_name: name,
    occurred_at: tbTime(at),
    service_name: o.service,
    service_version: o.version,
    region: o.region,
    synthetic: f?.synthetic ?? o.synthetic ?? false,
    data: f?.data ?? {},
  });

  const push = (input: unknown) => {
    const c = checkEvent(input);
    if (!c.ok) return drop('invalid', 1, refusal(input, c.why));
    if (c.clamped) drop('clock');
    room();
    events.push(c.value);
  };

  const t: Telemetry = {
    emit(name, fields, at) {
      safe(() => push(build(name, fields, at ?? now())), undefined);
    },
    start(name, fields) {
      const began = mono();
      let done = false;
      open++;
      return {
        end(more) {
          if (done) return;
          done = true;
          open--;
          safe(() => push(build(name, { ...fields, ...more, duration_ms: mono() - began } as EventFields<typeof name>, now())), undefined);
          if (open === 0) for (const r of opened.splice(0)) r();
        },
      };
    },
    turn(row) {
      safe(() => {
        const input = { region: o.region, ...row, schema_version: SCHEMA_VERSION };
        const c = checkTurn(input);
        if (!c.ok) return drop('invalid', 1, refusal(input, c.why));
        if (c.clamped) drop('clock');
        room();
        turns.push(c.value);
      }, undefined);
    },
    async flush(waitMs = 0) {
      try {
        if (open > 0 && waitMs > 0) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, waitMs);
            opened.push(() => (clearTimeout(timer), resolve()));
          });
          opened = [];
        }
        for (const data of pending.take()) push(build('telemetry.dropped', { data }, now()));
        if (!events.length && !turns.length) return;
        const batch = { events, turns };
        events = [];
        turns = [];
        if (!o.send) return;
        try {
          await o.send(batch);
        } catch {
          drop('send_failed', batch.events.length + batch.turns.length);
        }
      } catch {
        // A bug here must not reach the caller; the next flush reports what was counted.
      }
    },
    get buffered() {
      return events.length + turns.length;
    },
    get dropped() {
      return { ...dropped };
    },
  };
  return t;
}
