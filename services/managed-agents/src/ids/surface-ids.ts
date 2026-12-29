// A session's surface ids (design 022 3.1): derived, not looked up, so whoever accepts a message names
// its surface without a call. `sf_` + 16 of the SHA-256 of `<sessionId>\0<kind>\0<key>`, cut as the
// Slack ids are. The key is empty for `app` and `opc`, the thread's key (`team:channel:ts`) for `slack`,
// and the API key's id for `api`.

import type { SessionSurface } from "../api-objects/objects.js";
import type { Principal } from "../auth/principal.js";
import { parseSessionKey } from "../host-protocol/session-key.js";
import { crockford, crockfordNow } from "./slack-ids.js";

export const surfaceIdFor = async (sessionId: string, kind: string, key = ""): Promise<string> => `sf_${await crockford(`${sessionId}\0${kind}\0${key}`, 16)}`;

/** The same id while assembling a start from one synchronous snapshot of the session. */
export const surfaceIdForNow = (sessionId: string, kind: string, key = ""): string => `sf_${crockfordNow(`${sessionId}\0${kind}\0${key}`, 16)}`;

/** Whether a string is a surface id of the form above: what the SessionLog stores of one it is handed. */
export const isSurfaceId = (s: unknown): s is string => typeof s === "string" && /^sf_[0-9a-hjkmnp-tv-z]{16}$/.test(s);

/** A surface without its time: what whoever learns of one hands Org, which stamps `since`. */
export type SurfaceSpec = Omit<SessionSurface, "since">;

const NO_LINK: SessionSurface["link"] = { slack: null, client: null };

/** A session's `app` surface: always in its set. */
export const appSurface = async (sessionId: string): Promise<SurfaceSpec> => appSurfaceNow(sessionId);

/** `appSurface`, at once: for a session whose id is minted inside a transaction (a track's agent). */
export const appSurfaceNow = (sessionId: string): SurfaceSpec => ({ id: surfaceIdForNow(sessionId, "app"), kind: "app", link: NO_LINK });

/** A Slack thread's surface, by its key (`team:channel:ts`, host-protocol/session-key.ts); none for a malformed key. */
export async function slackSurface(sessionId: string, threadKey: string): Promise<SurfaceSpec | null> {
  const key = parseSessionKey(threadKey);
  if (!key) return null;
  return { id: await surfaceIdFor(sessionId, "slack", threadKey), kind: "slack", link: { slack: { team: key.teamId, channel: key.channelId, ts: key.threadTs }, client: null } };
}

/**
 * The surface a person's principal writes from: the app (`dashboard` is `app`, X14), `opc`, or an API key by its
 * credential's id. Null for an agent, the platform and Slack: a principal does not name a Slack thread, so the
 * Slack actor names it (`slackSurface`).
 */
export async function principalSurface(sessionId: string, p: Principal): Promise<SurfaceSpec | null> {
  if (p.kind !== "member" && p.kind !== "key") return null;
  if (p.via === "app" || p.via === "dashboard") return appSurface(sessionId);
  if (p.via === "opc") return { id: await surfaceIdFor(sessionId, "opc"), kind: "opc", link: NO_LINK };
  if (p.via === "api") return { id: await surfaceIdFor(sessionId, "api", p.credential.id), kind: "api", link: { slack: null, client: p.credential.id } };
  return null;
}
