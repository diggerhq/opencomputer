// `POST /telemetry`: the app's own measurements (design 022, 8.2; work 150, piece 1), one `app.turn` per
// turn and one `app.open` per thread opened (work 184), from web/src/surface/store/hot-path.ts, and one `app.load` per
// page load, from web/src/lib/page-load.ts, which becomes one `app.mark` per moment in it. Checked against a closed table, as opc's are
// (computer/src/api/cli-telemetry.ts): an unknown name, or a value of the wrong kind, refuses the whole
// fact. An unknown key is dropped and counted (`dropped_keys`, never its name): a page newer than the service loses that key alone. The organization and person are the credential's, never the body's; surface `app`.

import type { Principal } from "../../auth/principal.js";
import type { DataOf } from "../../telemetry/catalog.js";
import { gatewayTelemetry, type TelemetryEnv } from "../../telemetry/gateway.js";
import { isSessionId } from "../../ids/session-ids.js";
import { APP_MARKS, APP_MARKS_MAX } from "../../telemetry/app-load.js";
import { APP_OPEN_NUMBERS, APP_TURN_HOPS, APP_TURN_NUMBERS } from "../../telemetry/app-turn.js";

const DAY_MS = 86_400_000;
/** A count's bound per fact (#1334's third read): `hot_path` sums bucket counts across turns, so one made-up fact must not set the window's percentiles. */
const COUNT_MAX = 100_000;
/** A number named `…_ms` is a time, bounded by a day; any other is a count (deltas, buckets, flags). */
const boundOf = (k: string) => (k.endsWith("_ms") ? DAY_MS : COUNT_MAX);
const TURN_ID = /^tn_[0-9A-Za-z]{4,60}$/;
const FACTS = {
  "app.turn": { numbers: new Set<string>(APP_TURN_NUMBERS), signed: new Set<string>(APP_TURN_HOPS), turn: true },
  "app.open": { numbers: new Set<string>(APP_OPEN_NUMBERS), signed: new Set<string>(), turn: false },
};
const LOAD_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export interface AppMark { mark: string; on?: string; at: number; cached?: number }
export type AppFact =
  | { name: keyof typeof FACTS; data: Record<string, string | number> }
  | { name: "app.load"; data: { load_id: string; session_id?: string; marks: AppMark[]; dropped_keys?: number } };

/** A page load's marks. A mark or word this service does not know is dropped and counted, as an unknown key is. */
function loadFact(data: Record<string, unknown>): AppFact | { error: string } {
  const { load_id, session_id, marks } = data;
  if (typeof load_id !== "string" || !LOAD_ID.test(load_id)) return { error: "load_id is a UUID." };
  if (session_id !== undefined && (typeof session_id !== "string" || !isSessionId(session_id))) return { error: "session_id is a session's id." };
  if (!Array.isArray(marks) || !marks.length || marks.length > APP_MARKS_MAX) return { error: `marks is a list of 1 to ${APP_MARKS_MAX}.` };
  const kept: AppMark[] = [];
  let first: number | undefined;
  for (const m of marks as unknown[]) {
    if (!m || typeof m !== "object") return { error: "A mark is an object." };
    const { mark, on, at, cached } = m as Record<string, unknown>;
    if (typeof at !== "number" || !Number.isFinite(at) || at < 0 || Math.abs(at - (first ??= at)) > DAY_MS) return { error: "at is a time in ms, within a day of the first mark's." };
    if (cached !== undefined && cached !== 0 && cached !== 1) return { error: "cached is 0 or 1." };
    const words = typeof mark === "string" && Object.hasOwn(APP_MARKS, mark) ? APP_MARKS[mark] : undefined;
    if (!words || (words.length ? typeof on !== "string" || !words.includes(on) : on !== undefined)) continue;
    kept.push({ mark: mark as string, ...(words.length ? { on: on as string } : {}), at: Math.round(at), ...(cached !== undefined ? { cached } : {}) });
  }
  const dropped = marks.length - kept.length;
  return { name: "app.load", data: { load_id, ...(session_id ? { session_id } : {}), marks: kept, ...(dropped ? { dropped_keys: dropped } : {}) } };
}

/** The fact when it is one of FACTS as its table says; else why not. */
export function appFact(body: unknown): AppFact | { error: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { error: "The body is a JSON object." };
  const { name, data } = body as { name?: unknown; data?: unknown };
  if (name !== "app.turn" && name !== "app.open" && name !== "app.load") return { error: "name is app.turn, app.open or app.load." };
  if (!data || typeof data !== "object" || Array.isArray(data)) return { error: "data is an object." };
  if (name === "app.load") return loadFact(data as Record<string, unknown>);
  const table = FACTS[name];
  const out: Record<string, string | number> = {};
  let dropped = 0;
  for (const [k, v] of Object.entries(data)) {
    if (k === "session_id") {
      if (typeof v !== "string" || !isSessionId(v)) return { error: "session_id is a session's id." };
    } else if (k === "turn_id" && table.turn) {
      if (typeof v !== "string" || !TURN_ID.test(v)) return { error: "turn_id is a turn's id." };
    } else if (table.numbers.has(k)) {
      const max = boundOf(k);
      if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > max) return { error: `${k} is a number from 0 to ${max}.` };
    } else if (table.signed.has(k)) {
      if (typeof v !== "number" || !Number.isFinite(v) || Math.abs(v) > DAY_MS) return { error: `${k} is a number within ${DAY_MS} of 0.` };
    } else {
      dropped++;
      continue;
    }
    out[k] = typeof v === "number" ? Math.round(v) : v;
  }
  if (typeof out.session_id !== "string") return { error: "session_id is required." };
  if (table.turn && typeof out.turn_id !== "string") return { error: "turn_id is required." };
  if (dropped) out.dropped_keys = dropped;
  return { name, data: out };
}

/** Emit the fact; the promise is the send, for `waitUntil`. Never rejects. */
export function emitAppFact(env: TelemetryEnv, p: Pick<Principal, "org" | "subject">, fact: AppFact): Promise<void> {
  const { session_id } = fact.data;
  const turn_id = fact.name === "app.turn" ? fact.data.turn_id : undefined;
  const t = gatewayTelemetry(env, {
    base: {
      org_id: p.org, surface: "app",
      ...(session_id !== undefined ? { conversation_id: String(session_id) } : {}),
      ...(turn_id !== undefined ? { turn_id: String(turn_id) } : {}),
      ...(p.subject.startsWith("usr_") ? { person_id: p.subject } : {}),
    },
  });
  if (fact.name === "app.load") {
    const { load_id, marks, dropped_keys } = fact.data;
    for (const m of marks) t.emit("app.mark", { data: { load_id, ...m, ...(dropped_keys ? { dropped_keys } : {}) } });
    return t.done();
  }
  const { session_id: _s, turn_id: _t, ...rest } = fact.data;
  if (fact.name === "app.turn") t.emit("app.turn", { data: rest as DataOf<"app.turn"> });
  else t.emit("app.open", { data: rest as DataOf<"app.open"> });
  return t.done();
}
