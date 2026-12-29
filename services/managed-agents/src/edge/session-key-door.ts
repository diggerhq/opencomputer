/**
 * The platform's door for a session's key (design 031 3.2): whom the session acts as is known here, on every
 * request, before any route sees it. A key whose session acts as nobody opens nothing; a published bot's opens the
 * routes of auth/published-routes.ts. A person's thread goes on as it came, and each route judges it.
 *
 * A key that says its session is a person's thread is believed: a session's subject is written once, as it is made, so
 * Org could only say the same again. Every other key is asked about, as a bot may have been closed since it was signed.
 *
 * The answer stays on the identity (`subject`) for what decides further on, so one request has one answer. An Org that
 * cannot say is an error, never a pass.
 */

import { orgOf, type ActorEnv } from "../actors/addresses.js";
import { COMPUTER_PRINCIPAL } from "../auth/principal.js";
import { publishedMayCall } from "../auth/published-routes.js";
import type { RequestIdentity } from "./auth.js";
import { aheadOfDoor } from "./computer-grants.js";
import { API_SURFACE_HEADER, apiRefusal } from "../http/api/dispatch.js";
import { problem } from "./http.js";

/** The refusal, or null to go on. Null for every caller that is not a session. */
export async function sessionKeyDoor(request: Request, env: ActorEnv, identity: RequestIdentity, url: URL): Promise<Response | null> {
  const agent = identity.ocPrincipal?.kind === "agent" ? identity.ocPrincipal.session : undefined;
  if (identity.principal !== COMPUTER_PRINCIPAL && !agent) return null;
  const session = agent ?? identity.sessionKey;
  // api-edge writes both from one key. Two sessions in one assertion would be judged as one and served as the other.
  if (agent && identity.sessionKey && agent !== identity.sessionKey) {
    return refuse(request, "session_mismatch", "This request names two sessions.");
  }
  const listed = publishedMayCall(request.method, url.pathname);
  const asked = performance.now();
  if (session && identity.sessionPerson && session === identity.sessionKey) {
    identity.subject = { kind: "owner" };
  } else {
    // The routes that use a connection ask the Computer next whom the session's grants are for: asked beside Org, not
    // after it, as each is a trip of its own. Read only past the door (computer-grants.ts `grantAudience`).
    if (session && listed && !url.pathname.startsWith("/v1/computer/")) aheadOfDoor(env as unknown as Env, identity);
    identity.subject = session ? await orgOf(env, identity.accountId).subjectOf(session) : { kind: "none" };
  }
  identity.doorMs = performance.now() - asked;
  if (identity.subject.kind === "none") {
    return refuse(request, "session_ended", "This key's session does not exist, or acts as a bot that is not running.");
  }
  if (identity.subject.kind === "bot" && !listed) {
    return refuse(request, "published_bot", "A published bot cannot use this route.");
  }
  return null;
}

/** In the shape of the surface that asked: the session API's, or this gateway's. */
const refuse = (request: Request, reason: string, message: string): Response =>
  request.headers.get(API_SURFACE_HEADER) === "api" ? apiRefusal(request, 403, "forbidden", message, { reason }) : problem(403, reason, message);
