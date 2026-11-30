// `POST /telemetry`: the app's own measurements (design 022, 8.2; work 150, piece 1), one `app.turn` per
// turn from web/src/surface/store/hot-path.ts. Checked against a closed table, as opc's are
// (computer/src/api/cli-telemetry.ts): an unknown name or key, or a value of the wrong kind, refuses the
// whole fact. The organization and person are the credential's, never the body's; surface `app`.

import type { Principal } from "../../auth/principal.js";
import type { DataOf } from "../../telemetry/catalog.js";
import { gatewayTelemetry, type TelemetryEnv } from "../../telemetry/gateway.js";
import { isSessionId } from "../../ids/session-ids.js";
import { APP_TURN_HOPS, APP_TURN_NUMBERS } from "../../telemetry/app-turn.js";

const DAY_MS = 86_400_000;
const TURN_ID = /^tn_[0-9A-Za-z]{4,60}$/;
const NUMBERS = new Set<string>(APP_TURN_NUMBERS);
const HOPS = new Set<string>(APP_TURN_HOPS);

/** The fact's data when it is one `app.turn` as the table says; else why not. */
export function appTurnData(body: unknown): { data: Record<string, string | number> } | { error: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { error: "The body is a JSON object." };
  const { name, data } = body as { name?: unknown; data?: unknown };
  if (name !== "app.turn") return { error: "name is app.turn." };
  if (!data || typeof data !== "object" || Array.isArray(data)) return { error: "data is an object." };
  const out: Record<string, string | number> = {};
  for (const [k, v] of Object.entries(data)) {
    if (k === "session_id") {
      if (typeof v !== "string" || !isSessionId(v)) return { error: "session_id is a session's id." };
    } else if (k === "turn_id") {
      if (typeof v !== "string" || !TURN_ID.test(v)) return { error: "turn_id is a turn's id." };
    } else if (NUMBERS.has(k)) {
      if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > DAY_MS) return { error: `${k} is a number from 0 to ${DAY_MS}.` };
    } else if (HOPS.has(k)) {
      if (typeof v !== "number" || !Number.isFinite(v) || Math.abs(v) > DAY_MS) return { error: `${k} is a number within ${DAY_MS} of 0.` };
    } else return { error: `${k} is not a key of app.turn.` };
    out[k] = typeof v === "number" ? Math.round(v) : v;
  }
  if (typeof out.session_id !== "string" || typeof out.turn_id !== "string") return { error: "session_id and turn_id are required." };
  return { data: out };
}

/** Emit the fact; the promise is the send, for `waitUntil`. Never rejects. */
export function emitAppTurn(env: TelemetryEnv, p: Pick<Principal, "org" | "subject">, data: Record<string, string | number>): Promise<void> {
  const { session_id, turn_id, ...rest } = data;
  const t = gatewayTelemetry(env, {
    base: { org_id: p.org, surface: "app", turn_id: String(turn_id), conversation_id: String(session_id), ...(p.subject.startsWith("usr_") ? { person_id: p.subject } : {}) },
  });
  t.emit("app.turn", { data: rest as DataOf<"app.turn"> });
  return t.done();
}
