// Voice calls and dictation (design 035): a person's browser talks to Gemini Live directly, with a token minted
// here for that one session. `POST /work/voice/token { use }` answers `{ token, expiresAt }`.
//
// Invariants:
// - GEMINI_API_KEY stays here. The browser gets only an ephemeral token: one session (`uses: 1`), started within
//   NEW_SESSION_MS, usable for SESSION_MS.
// - Only a person mints one: an agent has no microphone.
// - Every token is one `voice.token` telemetry event and one log line, what a cap and billing will read.

import { isPerson, type Principal } from "../../auth/principal.js";
import { gatewayTelemetry, type TelemetryEnv } from "../../telemetry/gateway.js";
import type { Reply } from "./reply.js";
import { asObject, bodyOf } from "./request-body.js";
import { answerWork } from "./work-operations.js";

export interface VoiceEnv extends TelemetryEnv {
  /** OpenComputer's Gemini API key (a secret); unset: calls and dictation are off on this server. */
  GEMINI_API_KEY?: string;
}

export const GEMINI_TOKENS = "https://generativelanguage.googleapis.com/v1alpha/auth_tokens";
/** How long a token may be used once its session started, and how soon that session must start. */
export const SESSION_MS = 30 * 60_000;
export const NEW_SESSION_MS = 60_000;

export type VoiceUse = "call" | "dictation";
const USES: readonly VoiceUse[] = ["call", "dictation"];

export interface VoiceToken {
  token: string;
  /** When the session it starts can no longer send (ms). */
  expiresAt: number;
}

export async function voiceToken(request: Request, env: VoiceEnv, p: Principal, out: Reply, waitUntil?: (p: Promise<unknown>) => void): Promise<Response> {
  if (!isPerson(p)) return out.error(403, "forbidden", "Only a person starts a call or dictation.", { reason: "people_only" });
  const key = env.GEMINI_API_KEY?.trim();
  if (!key) return out.error(409, "feature_unavailable", "Voice is not enabled on this server.", { feature: "voice" });
  const parsed = await bodyOf(request);
  if ("error" in parsed) return out.error(...parsed.error);
  const use = (asObject(parsed.value)?.use ?? "call") as VoiceUse;
  if (!USES.includes(use)) return out.error(400, "invalid_request", "use is call or dictation.", { field: "use" });
  const now = Date.now();
  const expiresAt = now + SESSION_MS;
  let r: Response;
  try {
    r = await fetch(GEMINI_TOKENS, {
      method: "POST",
      headers: { "x-goog-api-key": key, "content-type": "application/json" },
      body: JSON.stringify({ uses: 1, expireTime: new Date(expiresAt).toISOString(), newSessionExpireTime: new Date(now + NEW_SESSION_MS).toISOString() }),
    });
  } catch {
    return out.error(502, "upstream_unavailable", "Could not reach Gemini.", { retryable: true });
  }
  if (!r.ok) {
    console.log(JSON.stringify({ level: "warn", event: "voice.token_failed", org_id: p.org, status: r.status, body: (await r.text()).slice(0, 300) }));
    return out.error(502, "upstream_unavailable", `Gemini answered ${r.status}.`, { retryable: r.status >= 500 });
  }
  const token = ((await r.json()) as { name?: unknown }).name;
  if (typeof token !== "string" || !token) return out.error(502, "upstream_unavailable", "Gemini sent no token.", { retryable: true });
  const data = { use };
  console.log(JSON.stringify({ level: "info", event: "voice.token", org_id: p.org, at: now, ...data }));
  const t = gatewayTelemetry(env, { service: "edge", base: { org_id: p.org } });
  t.emit("voice.token", { data });
  const sent = t.done();
  if (waitUntil) waitUntil(sent);
  return answerWork(out, "work.voice.token", { token, expiresAt });
}
