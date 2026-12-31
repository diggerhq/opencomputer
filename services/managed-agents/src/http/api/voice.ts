// Voice calls and dictation (design 035): a person's browser talks to Gemini Live directly, with a token minted
// here for that one session. `POST /work/voice/token { use }` answers `{ token, id, expiresAt, limited }`;
// `POST /work/voice/end { id }` when that session ends.
//
// Invariants:
// - GEMINI_API_KEY stays here. The browser gets only an ephemeral token: one session (`uses: 1`), started within
//   NEW_SESSION_MS, usable for SESSION_MS.
// - Only a person mints one: an agent has no microphone.
// - Every token is one `voice.token` telemetry event and one log line, what billing will read.
// - A person has VOICE_DAILY_MINUTES of voice per UTC day (calls and dictation together). A token reserves the
//   most it may run, at most what is left, and expires then, so Gemini itself ends a session past the cap. When
//   the session ends, what it did not use goes back: the time since the token was minted counts, never less.
//   A token never ended keeps its whole reservation. Without the database (a bare test) there is no cap.

import { isPerson, type Principal } from "../../auth/principal.js";
import { gatewayTelemetry, type TelemetryEnv } from "../../telemetry/gateway.js";
import type { Reply } from "./reply.js";
import { asObject, bodyOf } from "./request-body.js";
import { answerWork } from "./work-operations.js";

export interface VoiceEnv extends TelemetryEnv {
  /** OpenComputer's Gemini API key (a secret); unset: calls and dictation are off on this server. */
  GEMINI_API_KEY?: string;
  /** A person's voice minutes per UTC day; default DAILY_MINUTES. */
  VOICE_DAILY_MINUTES?: string;
  SERVERLESS_AGENTS_DB?: D1Database;
}

export const GEMINI_TOKENS = "https://generativelanguage.googleapis.com/v1alpha/auth_tokens";
/** How long a token may be used once its session started, and how soon that session must start. */
export const SESSION_MS = 30 * 60_000;
export const NEW_SESSION_MS = 60_000;
export const DAILY_MINUTES = 60;
/** Less than this left is none: a token too short to say anything with. */
export const MIN_LEFT_MS = 30_000;

export type VoiceUse = "call" | "dictation";
const USES: readonly VoiceUse[] = ["call", "dictation"];

export interface VoiceToken {
  token: string;
  /** What `POST /work/voice/end` takes when the session ends; absent when there is no cap. */
  id?: string;
  /** When the session it starts can no longer send (ms). */
  expiresAt: number;
  /** The cap made it shorter than a whole session: it ends with the person's minutes for today. */
  limited: boolean;
}

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const nextDay = (ms: number) => Date.parse(`${day(ms)}T00:00:00Z`) + 86_400_000;
const capMs = (env: VoiceEnv) => {
  const n = Number(env.VOICE_DAILY_MINUTES);
  return (Number.isFinite(n) && n >= 0 ? n : DAILY_MINUTES) * 60_000;
};

/** Takes up to `want` ms of the person's day; answers what it took, 0 when less than MIN_LEFT_MS is left. */
async function reserve(db: D1Database, subject: string, today: string, cap: number, want: number): Promise<number> {
  const row = await db.prepare("SELECT used_ms FROM voice_minutes WHERE subject = ? AND day = ?").bind(subject, today).first<{ used_ms: number }>();
  const used = row?.used_ms ?? 0;
  const take = Math.min(want, cap - used);
  if (take < MIN_LEFT_MS) return 0;
  // Only if no other reservation moved it since the read: two at once cannot both take the last minutes.
  const r = row
    ? await db.prepare("UPDATE voice_minutes SET used_ms = used_ms + ? WHERE subject = ? AND day = ? AND used_ms = ?").bind(take, subject, today, used).run()
    : await db.prepare("INSERT INTO voice_minutes (subject, day, used_ms) VALUES (?, ?, ?) ON CONFLICT DO NOTHING").bind(subject, today, take).run();
  return r.meta.changes === 1 ? take : reserve(db, subject, today, cap, want);
}

const giveBack = (db: D1Database, subject: string, today: string, ms: number) =>
  db.prepare("UPDATE voice_minutes SET used_ms = MAX(0, used_ms - ?) WHERE subject = ? AND day = ?").bind(ms, subject, today).run();

export async function voiceToken(request: Request, env: VoiceEnv, p: Principal, out: Reply, waitUntil?: (p: Promise<unknown>) => void): Promise<Response> {
  if (!isPerson(p)) return out.error(403, "forbidden", "Only a person starts a call or dictation.", { reason: "people_only" });
  const key = env.GEMINI_API_KEY?.trim();
  if (!key) return out.error(409, "feature_unavailable", "Voice is not enabled on this server.", { feature: "voice" });
  const parsed = await bodyOf(request);
  if ("error" in parsed) return out.error(...parsed.error);
  const use = (asObject(parsed.value)?.use ?? "call") as VoiceUse;
  if (!USES.includes(use)) return out.error(400, "invalid_request", "use is call or dictation.", { field: "use" });
  const now = Date.now();
  const db = env.SERVERLESS_AGENTS_DB;
  const today = day(now);
  const cap = capMs(env);
  const ms = db ? await reserve(db, p.subject, today, cap, SESSION_MS) : SESSION_MS;
  if (!ms) {
    const minutes = Math.round(cap / 60_000);
    return out.error(429, "voice_limit", `You have used today's ${minutes} minutes of calls and dictation; more tomorrow.`, {
      reason: "voice_limit", limit: minutes, retryAfter: new Date(nextDay(now)).toISOString(), retryable: false,
    });
  }
  const refund = () => (db ? giveBack(db, p.subject, today, ms).catch(() => undefined) : undefined);
  const expiresAt = now + ms;
  let r: Response;
  try {
    r = await fetch(GEMINI_TOKENS, {
      method: "POST",
      headers: { "x-goog-api-key": key, "content-type": "application/json" },
      body: JSON.stringify({ uses: 1, expireTime: new Date(expiresAt).toISOString(), newSessionExpireTime: new Date(now + NEW_SESSION_MS).toISOString() }),
    });
  } catch {
    await refund();
    return out.error(502, "upstream_unavailable", "Could not reach Gemini.", { retryable: true });
  }
  if (!r.ok) {
    await refund();
    console.log(JSON.stringify({ level: "warn", event: "voice.token_failed", org_id: p.org, status: r.status, body: (await r.text()).slice(0, 300) }));
    return out.error(502, "upstream_unavailable", `Gemini answered ${r.status}.`, { retryable: r.status >= 500 });
  }
  const token = ((await r.json()) as { name?: unknown }).name;
  if (typeof token !== "string" || !token) {
    await refund();
    return out.error(502, "upstream_unavailable", "Gemini sent no token.", { retryable: true });
  }
  let id: string | undefined;
  if (db) {
    id = `vs_${crypto.randomUUID().replaceAll("-", "")}`;
    await db.prepare("INSERT INTO voice_sessions (id, subject, day, reserved_ms, minted_at) VALUES (?, ?, ?, ?, ?)").bind(id, p.subject, today, ms, now).run();
  }
  const limited = ms < SESSION_MS;
  const data = { use, reserved_ms: ms, limited };
  console.log(JSON.stringify({ level: "info", event: "voice.token", org_id: p.org, at: now, ...data }));
  const t = gatewayTelemetry(env, { service: "edge", base: { org_id: p.org } });
  t.emit("voice.token", { data });
  const sent = t.done();
  if (waitUntil) waitUntil(sent);
  return answerWork(out, "work.voice.token", { token, ...(id ? { id } : {}), expiresAt, limited });
}

/** `POST /work/voice/end { id }`: the session ended; what it did not use of its reservation goes back. Once. */
export async function voiceEnd(request: Request, env: VoiceEnv, p: Principal, out: Reply): Promise<Response> {
  if (!isPerson(p)) return out.error(403, "forbidden", "Only a person starts a call or dictation.", { reason: "people_only" });
  const parsed = await bodyOf(request);
  if ("error" in parsed) return out.error(...parsed.error);
  const id = asObject(parsed.value)?.id;
  if (typeof id !== "string" || !id) return out.error(400, "invalid_request", "id is the token's id.", { field: "id" });
  const db = env.SERVERLESS_AGENTS_DB;
  if (!db) return answerWork(out, "work.voice.end", { usedMs: 0 });
  const now = Date.now();
  const s = await db.prepare("UPDATE voice_sessions SET ended_at = ? WHERE id = ? AND subject = ? AND ended_at IS NULL RETURNING day, reserved_ms, minted_at")
    .bind(now, id, p.subject).first<{ day: string; reserved_ms: number; minted_at: number }>();
  if (!s) return out.error(404, "not_found", "No such voice session, or it already ended.", { field: "id" });
  const usedMs = Math.min(s.reserved_ms, Math.max(0, now - s.minted_at));
  if (usedMs < s.reserved_ms) await giveBack(db, p.subject, s.day, s.reserved_ms - usedMs);
  return answerWork(out, "work.voice.end", { usedMs });
}
