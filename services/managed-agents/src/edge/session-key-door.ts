/**
 * The platform's door for a session's key (design 031 3.2): whom the session acts as is looked up here, on every
 * request, before any route sees it. A key whose session acts as nobody opens nothing; a published bot's opens the
 * routes of auth/published-routes.ts. A person's thread goes on as it came, and each route judges it.
 *
 * The answer stays on the identity (`subject`) for what decides further on, so one request has one answer. An Org that
 * cannot say is an error, never a pass.
 */

import { orgOf, type ActorEnv } from "../actors/addresses.js";
import { COMPUTER_PRINCIPAL } from "../auth/principal.js";
import { publishedMayCall } from "../auth/published-routes.js";
import type { RequestIdentity } from "./auth.js";
import { API_SURFACE_HEADER, apiRefusal } from "../http/api/dispatch.js";
import { problem } from "./http.js";

/** The refusal, or null to go on. Null for every caller that is not a session. */
export async function sessionKeyDoor(request: Request, env: ActorEnv, identity: RequestIdentity, url: URL): Promise<Response | null> {
  const agent = identity.ocPrincipal?.kind === "agent" ? identity.ocPrincipal.session : undefined;
  if (identity.principal !== COMPUTER_PRINCIPAL && !agent) return null;
  const session = agent ?? identity.sessionKey;
  identity.subject = session ? await orgOf(env, identity.accountId).subjectOf(session) : { kind: "none" };
  if (identity.subject.kind === "none") {
    return refuse(request, "session_ended", "This key's session does not exist, or acts as a bot that is not running.");
  }
  if (identity.subject.kind === "bot" && !publishedMayCall(request.method, url.pathname)) {
    return refuse(request, "published_bot", "A published bot cannot use this route.");
  }
  return null;
}

/** In the shape of the surface that asked: the session API's, or this gateway's. */
const refuse = (request: Request, reason: string, message: string): Response =>
  request.headers.get(API_SURFACE_HEADER) === "api" ? apiRefusal(request, 403, "forbidden", message, { reason }) : problem(403, reason, message);
