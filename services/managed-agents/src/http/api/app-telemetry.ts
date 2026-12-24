// `POST /telemetry`: the app's own measurements (design 022, 8.2; work 150, piece 1), one `app.turn` per
// turn and one `app.open` per thread opened and one `app.load` per load of the work app (work 184), from web/src/surface/store/hot-path.ts. Checked against a closed table, as opc's are
// (computer/src/api/cli-telemetry.ts): an unknown name, or a value of the wrong kind, refuses the whole
// fact. An unknown key is dropped and counted (`dropped_keys`, never its name): a page newer than the service loses that key alone. The organization and person are the credential's, never the body's; surface `app`.

import type { Principal } from "../../auth/principal.js";
import type { DataOf } from "../../telemetry/catalog.js";
import { gatewayTelemetry, type TelemetryEnv } from "../../telemetry/gateway.js";
import { isSessionId } from "../../ids/session-ids.js";
import { APP_LOAD_NUMBERS, APP_OPEN_NUMBERS, APP_TURN_HOPS, APP_TURN_NUMBERS } from "../../telemetry/app-turn.js";

const DAY_MS = 86_400_000;
/** A count's bound per fact (#1334's third read): `hot_path` sums bucket counts across turns, so one made-up fact must not set the window's percentiles. */
const COUNT_MAX = 100_000;
/** A number named `…_ms` is a time, bounded by a day; any other is a count (deltas, buckets, flags). */
const boundOf = (k: string) => (k.endsWith("_ms") ? DAY_MS : COUNT_MAX);
const TURN_ID = /^tn_[0-9A-Za-z]{4,60}$/;
const FACTS = {
  "app.turn": { numbers: new Set<string>(APP_TURN_NUMBERS), signed: new Set<string>(APP_TURN_HOPS), turn: true, session: true },
  "app.open": { numbers: new Set<string>(APP_OPEN_NUMBERS), signed: new Set<string>(), turn: false, session: true },
  "app.load": { numbers: new Set<string>(APP_LOAD_NUMBERS), signed: new Set<string>(), turn: false, session: false },
};
export type AppFact = { name: keyof typeof FACTS; data: Record<string, string | number> };

/** The fact when it is one of FACTS as its table says; else why not. */
export function appFact(body: unknown): AppFact | { error: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { error: "The body is a JSON object." };
  const { name, data } = body as { name?: unknown; data?: unknown };
  if (name !== "app.turn" && name !== "app.open" && name !== "app.load") return { error: "name is app.turn, app.open or app.load." };
  if (!data || typeof data !== "object" || Array.isArray(data)) return { error: "data is an object." };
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
  if (table.session && typeof out.session_id !== "string") return { error: "session_id is required." };
  if (table.turn && typeof out.turn_id !== "string") return { error: "turn_id is required." };
  if (dropped) out.dropped_keys = dropped;
  return { name, data: out };
}

/** Emit the fact; the promise is the send, for `waitUntil`. Never rejects. */
export function emitAppFact(env: TelemetryEnv, p: Pick<Principal, "org" | "subject">, fact: AppFact): Promise<void> {
  const { session_id, turn_id, ...rest } = fact.data;
  const t = gatewayTelemetry(env, {
    base: {
      org_id: p.org, surface: "app",
      ...(session_id !== undefined ? { conversation_id: String(session_id) } : {}),
      ...(turn_id !== undefined ? { turn_id: String(turn_id) } : {}),
      ...(p.subject.startsWith("usr_") ? { person_id: p.subject } : {}),
    },
  });
  if (fact.name === "app.turn") t.emit("app.turn", { data: rest as DataOf<"app.turn"> });
  else if (fact.name === "app.open") t.emit("app.open", { data: rest as DataOf<"app.open"> });
  else t.emit("app.load", { data: rest as DataOf<"app.load"> });
  return t.done();
}
