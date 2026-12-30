// The Computer session API over HTTP (work 084, opc/docs/api/http): the routes the opencomputer
// edge forwards with `x-opencomputer-surface: api` under `/v1/computer/…` (computer_api.ts in
// opencomputer). Tracks and threads (spec 37): the actors' routes are session-routes.ts and
// work-routes.ts, all as the caller's principal (spec 34.3). The Computer DO keeps its own routes
// (secrets, tickets), served here.
//
// Every response carries a `req_` request id (the caller's when it sent a valid one), as
// `x-request-id` and in error bodies, and a `Server-Timing` of the time spent here.
//
// Telemetry: one `httpapi.request` per request (request-facts.ts), after the response is made, sent
// through the caller's `waitUntil` (never awaited here).

import { isPerson } from "../../auth/principal.js";
import { NO_USER, type RequestIdentity } from "../../edge/auth.js";
import { crockfordId } from "../../ids/crockford.js";
import { computerOf, orgOf } from "../../actors/addresses.js";
import { capabilities } from "../../api-objects/capabilities.js";
import { attachmentsOf } from "../../attachments/store.js";
import type { ComputerEdgeEnv } from "../../actors/computer/config.js";
import { errorText } from "../../durable/outbox.js";
import { isSessionId, workOsUserOf } from "../../ids/session-ids.js";
import { TICKET_MAX_SESSIONS } from "../../wire/ticket.js";
import type { ApiOp, ApiReply, ApiRequest, ConnectionsApiOp, SessionComputerOp } from "../../actors/computer/contract.js";
import type { SecretsApiOp } from "../../actors/computer/held-for-org/secrets/secrets-store.js";
import { Reply } from "./reply.js";
import { bodyOf } from "./request-body.js";
import { requestFact, timedActors } from "./request-facts.js";
import { ACTOR_OPS, matchApiRoute, scopeOf } from "./route-table.js";
import { appFact, emitAppFact } from "./app-telemetry.js";
import { actorRoute } from "./session-routes.js";
import { slackFile } from "./slack-file.js";
import { routeComputerServiceConnections } from "../../edge/computer-service-connections.js";

/** What api-http needs of the Computer DO stub. */
export interface ComputerApiStub {
  computerApi(accountId: string, caller: ApiRequest, op: ApiOp | SecretsApiOp | SessionComputerOp | ConnectionsApiOp): Promise<ApiReply>;
}

const REQUEST_ID = /^req_[0-9A-Za-z_-]{4,60}$/;

/** An API error for a refusal made before routing (routes.ts): the same shape, request id and header as the rest. */
export function apiRefusal(request: Request, status: number, code: string, message: string, extra: Record<string, unknown> = {}): Response {
  return replyTo(request).error(status, code, message, extra);
}

/** Replies in the API's shape, under the request's id when it came with one. */
export function replyTo(request: Request): Reply {
  const incoming = request.headers.get("x-request-id");
  return new Reply(incoming && REQUEST_ID.test(incoming) ? incoming : crockfordId("req", 12));
}

/** The header the opencomputer edge sets on its computer mount's requests only, stripping a client's. */
export const API_SURFACE_HEADER = "x-opencomputer-surface";

/**
 * A request of the API surface for anything under `/v1/computer` that is not a route of the table: refused here, before
 * the routes that answer there for other callers (the host's socket, Slack's install, signed object URLs) see it. The
 * edge forwards every `/computer/*` call, so this is where the API ends. Null for every other request.
 */
export function offApiTable(request: Request, url: URL): Response | null {
  if (request.headers.get(API_SURFACE_HEADER) !== "api") return null;
  if (url.pathname !== "/v1/computer" && !url.pathname.startsWith("/v1/computer/")) return null;
  if (matchApiRoute(request.method, url.pathname.slice("/v1/computer".length))) return null;
  return apiRefusal(request, 404, "not_found", "No such route.");
}

/**
 * An API route; `suffix` is the path after `/v1/computer`. `waitUntil` keeps the request's
 * `httpapi.request` send alive past the response (without it, the event is built and dropped).
 */
export async function routeComputerApi(
  request: Request,
  env: ComputerEdgeEnv,
  identity: RequestIdentity,
  accountId: string,
  computer: ComputerApiStub,
  suffix: string,
  waitUntil?: (promise: Promise<unknown>) => void,
): Promise<Response> {
  const incoming = request.headers.get("x-request-id");
  const out = new Reply(incoming && REQUEST_ID.test(incoming) ? incoming : crockfordId("req", 12));
  let response: Response | undefined;
  try {
    response = await routeApi(request, env, identity, accountId, computer, suffix, out, waitUntil);
    return response;
  } finally {
    requestFact(env, identity, request.method, out, response?.status ?? 500, waitUntil);
  }
}

/** Whom this isolate has told a Computer of, oldest out first: one call per person, not one per request. */
const NOTED = new Set<string>();
const NOTED_MAX = 1_024;
/** How long a person's call waits for that at most. */
const NOTE_MS = 1_000;

/**
 * Has the organization's Computer know who is behind a member id nothing inverts, before anything of theirs is made: a
 * session names its owner by that id alone, and grants and model access look the person up by it. A Computer that does
 * not answer, or not in time, fails no call; the person's next one tells it again.
 */
export async function notePerson(env: ComputerEdgeEnv, { ocPrincipal: p, userId }: RequestIdentity, accountId: string): Promise<void> {
  if (!p || !isPerson(p) || userId === NO_USER || workOsUserOf(p.subject)) return;
  const who = `${accountId}\0${userId}`;
  if (NOTED.has(who)) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      computerOf(env, accountId).notePerson(accountId, userId),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("no answer in time")), NOTE_MS); }),
    ]);
  } catch (error) {
    console.warn(JSON.stringify({ level: "warn", event: "computer.person_not_noted", message: errorText(error) }));
    return;
  } finally {
    clearTimeout(timer);
  }
  if (NOTED.size >= NOTED_MAX) NOTED.delete(NOTED.values().next().value!);
  NOTED.add(who);
}

async function routeApi(
  request: Request,
  bindings: ComputerEdgeEnv,
  identity: RequestIdentity,
  accountId: string,
  stub: ComputerApiStub,
  suffix: string,
  out: Reply,
  waitUntil?: (promise: Promise<unknown>) => void,
): Promise<Response> {
  const { env, computer } = timedActors(bindings, stub, out.facts);
  const route = matchApiRoute(request.method, suffix);
  if (!route) return out.error(404, "not_found", "No such route.");
  out.facts.op = route.op;
  if (route.sessionId) out.facts.sessionId = route.sessionId;
  const p = identity.ocPrincipal;
  if (!p) return out.error(401, "unauthenticated", "The request names no principal.");
  out.facts.via = p.via;
  if (p.subject.startsWith("usr_")) out.facts.member = p.subject;
  const claimed = request.headers.get("x-oc-principal");
  if (claimed !== null && claimed !== `${p.org}/${p.subject}`) {
    return out.error(403, "principal_mismatch", "x-oc-principal is not this credential's principal.");
  }
  // Only people set secrets (work 095): a session's own key, whatever it names, is refused.
  if ((route.op === "secrets" || route.op.startsWith("secrets.")) && p.kind === "agent") {
    return out.error(403, "forbidden", "Sessions cannot read or set secrets over this API.", { reason: "computer_principal" });
  }
  // Nor grant themselves connections (work 080): only the person does, from the app.
  if (route.op.startsWith("connections.") && p.kind !== "member") {
    return out.error(403, "forbidden", "Only a signed-in person grants connections.", { reason: "not_a_person" });
  }
  const scope = scopeOf(route.op);
  if (scope && !p.scopes.includes(scope)) {
    return out.error(403, "forbidden", `This key does not have the ${scope} scope.`, { reason: "missing_scope", scope });
  }
  await notePerson(env, identity, accountId);
  if (route.op.startsWith("service-connections.")) {
    // What the computer may use (work 080): the dashboard's route, which judges who may change it, answers as it does there.
    const response = await routeComputerServiceConnections(request, bindings as unknown as Parameters<typeof routeComputerServiceConnections>[1], identity);
    if (!response) return out.error(404, "not_found", "No such route.");
    response.headers.set("x-request-id", out.requestId);
    return response;
  }
  if (route.op === "attachments.slack") return slackFile(request, env.BLUE_CHANNEL_ENCRYPTION_KEY, p, route.sessionId!, out);
  const idem = request.headers.get("idempotency-key") ?? undefined;
  if (idem !== undefined && !/^[\x21-\x7e]{1,255}$/.test(idem)) return out.error(400, "invalid_request", "Idempotency-Key is 1 to 255 printable characters.", { field: "Idempotency-Key" });
  if (ACTOR_OPS.has(route.op)) {
    // `Session.owner`'s name and email: the credential's, for a person or their key.
    const person = p.kind === "member" || p.kind === "key" ? { name: identity.userName ?? null, email: identity.userEmail ?? null } : undefined;
    const analyticsUserId = p.kind === "member" || p.kind === "key" ? identity.userId : undefined;
    return actorRoute(request, env, p, person, route, idem, out, waitUntil, analyticsUserId);
  }
  // The Computer's own routes (secrets, tickets), as the same principal.
  const ua = request.headers.get("user-agent");
  const caller: ApiRequest = {
    principal: p,
    name: identity.userName ?? null,
    email: identity.userEmail ?? null,
    client: ua ? ua.replace(/[^\x20-\x7e]|\|/g, "").slice(0, 64) || null : null,
    ...(identity.apiKey ? { apiKey: identity.apiKey } : {}),
    requestId: out.requestId,
    userAgent: ua,
  };
  const call = (op: ApiOp | SecretsApiOp | SessionComputerOp | ConnectionsApiOp) => computer.computerApi(accountId, caller, op).then((reply) => out.of(reply));

  if (route.op === "secrets") return out.error(409, "feature_unavailable", "Only organization secrets can be set over this API for now.", { feature: "secrets" });
  if (route.op === "secrets.list") return call({ op: "secrets.list" });
  if (route.op === "computer.get") {
    // Inspect's computer read: Org judges who may see the session (else 404); the Computer answers without waking.
    const sessionId = route.sessionId!;
    if (!isSessionId(sessionId) || !(await orgOf(env, p.org).getSession(p, sessionId)).ok) return out.error(404, "session_not_found", "No such session.");
    return call({ op: "session.computer", sessionId });
  }
  if (route.op.startsWith("connections.session.")) {
    const sessionId = route.sessionId!;
    if (!isSessionId(sessionId) || !(await orgOf(env, p.org).getSession(p, sessionId)).ok) return out.error(404, "session_not_found", "No such session.");
    // What a published bot may use is changed on the bot, never in one of its threads (design 031 3.2).
    if ((await orgOf(env, p.org).subjectOf(sessionId)).kind !== "owner") {
      return out.error(403, "forbidden", "What a published bot can use is changed on the bot.", { reason: "published_bot" });
    }
    if (route.op === "connections.session.get") return call({ op: "connections.session.get", sessionId, service: route.sub! });
    const parsed = await bodyOf(request);
    if ("error" in parsed) return out.error(...parsed.error);
    return call({ op: "connections.session.grant", sessionId, service: route.sub!, body: parsed.value });
  }
  if (route.op.startsWith("secrets.session.")) {
    // A session's own layer: Org judges who may see the session (else 404); the Computer holds its runner.
    const sessionId = route.sessionId!;
    if (!isSessionId(sessionId) || !(await orgOf(env, p.org).getSession(p, sessionId)).ok) return out.error(404, "session_not_found", "No such session.");
    // A published bot has no secrets, and none are kept on its threads (design 031 3.2).
    if ((await orgOf(env, p.org).subjectOf(sessionId)).kind !== "owner") {
      return out.error(403, "forbidden", "A published bot has no secrets.", { reason: "published_bot" });
    }
    if (route.op === "secrets.session.list") return call({ op: "secrets.session.list", sessionId });
  }
  if (route.op.startsWith("secrets.")) {
    const name = route.sub!;
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name)) {
      if (route.op === "secrets.put" || route.op === "secrets.session.put") return out.error(400, "invalid_name", "A name is letters, digits and _, not starting with a digit (at most 64).", { field: "name" });
      return out.error(404, "secret_not_found", route.sessionId ? "No such secret on this session." : "No such organization secret.");
    }
    if (route.op === "secrets.events") return call({ op: "secrets.events", name });
    if (route.op === "secrets.delete") return call({ op: "secrets.delete", name });
    if (route.op === "secrets.session.delete") return call({ op: "secrets.session.delete", sessionId: route.sessionId!, name });
    const parsed = await bodyOf(request);
    if ("error" in parsed) return out.error(...parsed.error);
    return call(route.op === "secrets.session.put"
      ? { op: "secrets.session.put", sessionId: route.sessionId!, name, body: parsed.value }
      : { op: "secrets.put", name, body: parsed.value });
  }
  if (route.op === "me") return call({ op: "me" });
  // The person is typing a new thread's first message (work 184): no body, and nothing waits for the answer.
  if (route.op === "prepare") return call({ op: "prepare" });
  if (route.op === "capabilities" && !route.sessionId) return out.send(200, { capabilities: capabilities(attachmentsOf(env) !== null) });

  const needsBody = request.method === "POST" || request.method === "PATCH" || request.method === "PUT";
  let body: unknown;
  if (needsBody) {
    const parsed = await bodyOf(request);
    if ("error" in parsed) return out.error(...parsed.error);
    body = parsed.value;
  }
  if (route.op === "telemetry") {
    const fact = appFact(body);
    if ("error" in fact) return out.error(400, "invalid_request", fact.error);
    // Only a session the caller may see: Org judges, as for every per-session route. A page's load may name none.
    if (fact.data.session_id !== undefined && !(await orgOf(env, p.org).getSession(p, String(fact.data.session_id))).ok) return out.error(404, "session_not_found", "No such session.");
    const sent = emitAppFact(env, p, fact);
    if (waitUntil) waitUntil(sent);
    return out.send(202, { accepted: true });
  }
  if (route.op === "ticket") {
    // Owner first (spec 36.1): a ticket names only sessions the caller may use; the relay checks again on attach.
    // A body the Computer refuses anyway (no key, a project key, an agent's, a bad list) goes there for its answer.
    const named = body && typeof body === "object" && !Array.isArray(body) ? (body as { sessionIds?: unknown }).sessionIds : undefined;
    const mints = identity.apiKey && identity.apiKey.kind !== "project" && p.kind !== "agent";
    if (mints && Array.isArray(named) && named.length <= TICKET_MAX_SESSIONS && named.every((id) => typeof id === "string" && isSessionId(id))) {
      const org = orgOf(env, p.org);
      const seen = await Promise.all([...new Set(named as string[])].map((id) => org.getSession(p, id)));
      if (seen.some((r) => !r.ok)) return out.error(404, "session_not_found", "No such session.");
    }
    return call({ op: "ticket", body });
  }

  // Per-session capabilities: the same for every session, once Org says the principal may see it.
  const sessionId = route.sessionId!;
  if (!isSessionId(sessionId) || !(await orgOf(env, p.org).getSession(p, sessionId)).ok) return out.error(404, "session_not_found", "No such session.");
  return out.send(200, { capabilities: capabilities(attachmentsOf(env) !== null) });
}
