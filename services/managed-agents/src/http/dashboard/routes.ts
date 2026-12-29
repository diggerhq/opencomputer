// The computer's edge routes (work 052, "API contract").
//
// Dashboard routes, behind the opencomputer edge's assertion
// (authenticateRequest; organization = identity.accountId):
//   GET    /v1/computer                 → { computer, slack, github, plan }
//   POST   /v1/computer                 → same body; creates, wakes or retries the computer
//                                          (idempotent; not needed to start one: the Slack install does)
//   GET    /v1/computer/sessions        → { sessions }
//   PUT    /v1/computer/agent/claude    {token} → { agent, verified, via }   (work 081)
//   DELETE /v1/computer/agent/claude    → 204
//   POST   /v1/computer/agent/claude/resume → { agent }
//   PUT    /v1/computer/agent/codex     {authJson} → { agent }             (work 082)
//   DELETE /v1/computer/agent/codex     → 204
//   PUT    /v1/computer/agent/choice    {choice} → { agent }
//   GET    /v1/computer/model-key       → { keys: { anthropic, openai } }, each { set, last4?, setAt? }   (the organization's API keys)
//   PUT    /v1/computer/model-key/{anthropic|openai}  {key} → { key }   admins only; the key is never echoed
//   DELETE /v1/computer/model-key/{anthropic|openai}  → 204             admins only
//   GET    /v1/computer/model-fallbacks → { fallbacks: { anthropic, openai }, canManage, connect }, each a list in order
//                                         (work 164); `connect`: subscriptions can be added by a connect code
//   POST   /v1/computer/model-fallbacks/{anthropic|openai}  {kind, label?, key} → { fallback }   admins only
//   POST   /v1/computer/model-fallbacks/{anthropic|openai}/connect-code {label?} → { code, expiresAt }   admins only;
//                                         `model connect claude|codex --code` adds the login as the next fallback
//   PUT    /v1/computer/model-fallbacks/{anthropic|openai}/order  {ids} → { fallbacks }    admins only
//   PATCH  /v1/computer/model-fallbacks/{id}  {label} → { fallback }       admins only
//   DELETE /v1/computer/model-fallbacks/{id}  → 204                        admins only
//   POST   /v1/computer/agent/connect-code {purpose?} → { code, expiresAt } (work 082, CLI connect;
//                                                  purpose connect|link, work 083)
//   GET and POST /v1/computer also carry `agent`, the caller's (work 081).
//
// Provider and host routes, without the assertion (their own auth):
//   GET  /v1/computer/host?organizationId=<id>     WebSocket; the organization's host token
//   POST /v1/computer/agent/connect                {code, provider, token | authJson} → { provider, connected }
//                                                  the connect code is the auth (connect-codes.ts)
//
// When the computer is created: on the Slack install (the OAuth callback's
// success), not on a visit to the page. GET answers `computer: null` until
// then. A Slack message for a linked organization with no computer creates
// one too (ensureAwake), as a safety net.
//
// Public responses never name the cloud, region, VM size or private host
// (002, forbidden vocabulary).

import { NO_USER, type RequestIdentity } from "../../edge/auth.js";
import { json, problem } from "../../edge/http.js";
import { AGENT_CHOICES, type AgentChoice } from "../../actors/computer/held-for-org/model-access/model-access.js";
import type { GitHubInstallation } from "../../protocol.js";
import { type ComputerEdgeEnv } from "../../actors/computer/config.js";
import type { ComputerOverview } from "../../actors/computer/durable-object.js";
import type { OrgKeyProvider } from "../../actors/computer/contract.js";
import { isPoolId } from "../../ids/computer-names.js";
import { liveOf, orgOf } from "../../actors/addresses.js";
import { API_SURFACE_HEADER, apiRefusal, type ComputerApiStub, routeComputerApi } from "../api/dispatch.js";
import { memberId } from "../../ids/session-ids.js";
import { agentBody, CODEX_BODY_MAX_BYTES } from "../agent-body.js";
import { computerOf, reservedName } from "../computer-objects.js";

/** The fallback routes (work 164): the list, one provider's (add, `/order`), or one fallback by id. */
const FALLBACK_ROUTE = /^(GET|POST|PUT|PATCH|DELETE) \/v1\/computer\/model-fallbacks(?:\/(anthropic|openai)(\/order|\/connect-code)?|\/(fb_[0-9a-f]{16}))?$/;

function fallbackRouteOf(route: string): RegExpExecArray | null {
  const match = FALLBACK_ROUTE.exec(route);
  if (!match) return null;
  const [, method, provider, order, id] = match;
  const valid =
    (method === "GET" && !provider && !id) ||
    (method === "POST" && provider && order !== "/order") ||
    (method === "PUT" && provider && order === "/order") ||
    ((method === "PATCH" || method === "DELETE") && id);
  return valid ? match : null;
}

/**
 * The organization's managed model key was bound or deleted (work 058): its
 * computer refreshes its stored copy and sends the host fresh credentials.
 * A reserved name has none: nothing. Never throws.
 */
export async function computerModelKeyChanged(env: ComputerEdgeEnv, accountId: string): Promise<void> {
  if (reservedName(accountId)) return;
  try {
    await computerOf(env, accountId).modelKeyChanged();
  } catch (error) {
    console.warn(JSON.stringify({ level: "warn", event: "computer.model_key_push_failed", accountId, message: error instanceof Error ? error.message : "unknown" }));
  }
}

/** The dashboard's `github`: the organization's managed installations (work 028). */
async function gitHubOf(env: ComputerEdgeEnv, accountId: string) {
  const account = env.ACCOUNTS.getByName(accountId) as unknown as {
    listGitHubInstallations(): Promise<GitHubInstallation[]>;
  };
  const installations = (await account.listGitHubInstallations())
    .filter((installation) => installation.state === "active")
    .map((installation) => ({ id: String(installation.id), accountLogin: installation.accountLogin }));
  return { connected: installations.length > 0, installations };
}

async function body(env: ComputerEdgeEnv, accountId: string, userId?: string, overview?: ComputerOverview) {
  const view = overview ?? (await computerOf(env, accountId).overview(accountId, userId));
  return {
    computer: view.computer,
    slack: view.slack,
    github: await gitHubOf(env, accountId),
    plan: view.plan,
    ...(view.agent ? { agent: view.agent } : {}),
  };
}

/** The edge's `SyncedComputerKey`, checked. */
function syncedKeyOf(value: unknown): { id: string; hash: string; kind: "user" | "project"; scopes: string[]; expiresAt: string | null; userId: string | null } | null {
  if (!value || typeof value !== "object") return null;
  const k = value as Record<string, unknown>;
  if (typeof k.id !== "string" || !k.id || typeof k.hash !== "string" || !/^[0-9a-f]{64}$/.test(k.hash)) return null;
  if (k.kind !== "user" && k.kind !== "project") return null;
  if (!Array.isArray(k.scopes) || !k.scopes.every((x) => typeof x === "string")) return null;
  if (k.expiresAt != null && typeof k.expiresAt !== "string") return null;
  if (k.userId != null && typeof k.userId !== "string") return null;
  return { id: k.id, hash: k.hash, kind: k.kind, scopes: k.scopes as string[], expiresAt: (k.expiresAt as string | null) ?? null, userId: (k.userId as string | null) ?? null };
}

/** `POST /v1/internal/live/revoke {org, credentialId}`: from the edge only, never an API key or the session API's mount. */
async function liveRevoke(request: Request, env: ComputerEdgeEnv, identity: RequestIdentity): Promise<Response> {
  if (request.method !== "POST") return problem(405, "method_not_allowed", "POST only");
  // The edge asserts the organization with no user: `authenticateRequest` names that caller `NO_USER`.
  if (identity.kind !== "user" || identity.userId !== NO_USER || identity.principal || identity.projectId || identity.apiKey) return problem(403, "forbidden", "Revocations come from the edge");
  const input = await agentBody(request);
  if (input instanceof Response) return input;
  if (input.org !== identity.accountId) return problem(403, "forbidden", "org is not the asserted organization");
  if (typeof input.credentialId !== "string" || !input.credentialId || input.credentialId.length > 200) return problem(400, "invalid_request", "credentialId is required");
  await liveOf(env, identity.accountId).revoke(input.credentialId);
  return new Response(null, { status: 204 });
}

/** Dashboard routes; null when the path is not one of them. */
export async function routeComputerDashboard(
  request: Request,
  env: ComputerEdgeEnv,
  identity: RequestIdentity,
  /** Keeps telemetry sends alive past the response (the Worker's `ctx.waitUntil`). */
  waitUntil?: (promise: Promise<unknown>) => void,
): Promise<Response | null> {
  const url = new URL(request.url);
  // A credential ended (spec 18.7): the edge, asserted as the organization, has its Live close the sockets it opened.
  if (url.pathname === "/v1/internal/live/revoke") return liveRevoke(request, env, identity);
  if (url.pathname !== "/v1/computer" && !url.pathname.startsWith("/v1/computer/")) return null;
  const route = `${request.method} ${url.pathname}`;
  // Work 084: the session API (http/api/dispatch.ts). The opencomputer edge sets the surface header on
  // the routes of its computer mount only, and strips a client's.
  if (request.headers.get(API_SURFACE_HEADER) === "api") {
    if (identity.kind !== "user") return apiRefusal(request, 403, "forbidden", "Not a person's credential.");
    if (identity.projectId) return apiRefusal(request, 403, "forbidden", "Project keys cannot use sessions.", { reason: "project_key" });
    if (reservedName(identity.accountId) || isPoolId(identity.accountId)) return apiRefusal(request, 403, "forbidden", "Not an organization.");
    const stub = computerOf(env, identity.accountId) as unknown as ComputerApiStub;
    return routeComputerApi(request, env, identity, identity.accountId, stub, url.pathname.slice("/v1/computer".length), waitUntil);
  }
  // Work 084: the edge's API key events (opencomputer computer_keys.ts), asserted as the
  // organization; never from an API key or the session API's mount.
  if (route === "POST /v1/computer/keys/sync" || route === "POST /v1/computer/keys/revoke") {
    if (identity.kind !== "user" || identity.projectId || identity.apiKey) return problem(403, "forbidden", "Key events come from the edge");
    if (reservedName(identity.accountId) || isPoolId(identity.accountId)) return problem(403, "forbidden", "Not an organization");
    const input = await agentBody(request);
    if (input instanceof Response) return input;
    const computer = computerOf(env, identity.accountId);
    if (route === "POST /v1/computer/keys/revoke") {
      if (typeof input.keyId !== "string" || !input.keyId) return problem(400, "invalid_request", "keyId is required");
      return json({ revoked: await computer.keysRevoke(identity.accountId, input.keyId) });
    }
    const key = syncedKeyOf(input.key);
    if (!key) return problem(400, "invalid_request", "key is not a key");
    // The member is the asserted caller's; the body's userId may only repeat it.
    if (key.userId !== null && key.userId !== identity.userId) return problem(403, "forbidden", "key.userId is not the asserted user");
    await computer.keysSync(identity.accountId, { ...key, member: await memberId(identity.userId) });
    return new Response(null, { status: 204 });
  }
  // Design 027 5.1: a member was removed, told by the edge as a key's revocation is.
  if (route === "POST /v1/computer/members/left") {
    if (identity.kind !== "user" || identity.projectId || identity.apiKey) return problem(403, "forbidden", "Member events come from the edge");
    if (reservedName(identity.accountId) || isPoolId(identity.accountId)) return problem(403, "forbidden", "Not an organization");
    const input = await agentBody(request);
    if (input instanceof Response) return input;
    if (typeof input.userId !== "string" || !input.userId) return problem(400, "invalid_request", "userId is required");
    await orgOf(env, identity.accountId).memberLeft(await memberId(input.userId));
    return new Response(null, { status: 204 });
  }
  const known = [
    "GET /v1/computer",
    "POST /v1/computer",
    "GET /v1/computer/sessions",
    "PUT /v1/computer/agent/claude/plans",
    "POST /v1/computer/agent/claude/plans",
    "PUT /v1/computer/agent/claude",
    "DELETE /v1/computer/agent/claude",
    "POST /v1/computer/agent/claude/resume",
    "PUT /v1/computer/agent/codex",
    "DELETE /v1/computer/agent/codex",
    "PUT /v1/computer/agent/choice",
    "POST /v1/computer/agent/connect-code",
    "GET /v1/computer/model-key",
    "PUT /v1/computer/model-key/anthropic",
    "DELETE /v1/computer/model-key/anthropic",
    "PUT /v1/computer/model-key/openai",
    "DELETE /v1/computer/model-key/openai",
    "POST /v1/computer/connection-link",
    "POST /v1/computer/connection-link/grant",
  ];
  const fallbackRoute = fallbackRouteOf(route);
  if (!known.includes(route) && !fallbackRoute) return null;
  if (identity.kind !== "user" || identity.projectId) {
    return problem(403, "forbidden", "The computer is managed from the dashboard");
  }
  const accountId = identity.accountId;
  // Pool computers and internal objects share the namespace with organizations.
  if (reservedName(accountId) || isPoolId(accountId)) return problem(403, "forbidden", "Not an organization");
  const computer = computerOf(env, accountId);

  if (route === "GET /v1/computer") return json(await body(env, accountId, identity.userId));

  // Work 081. The token is in the request body only: never logged, never echoed.
  if (route === "PUT /v1/computer/agent/claude" || route.endsWith("/claude/plans")) {
    const input = await agentBody(request);
    if (input instanceof Response) return input;
    const result = route.endsWith("/plans")
      ? await computer.agentClaudePlans(accountId, identity.userId, request.method === "PUT", input)
      : await computer.agentConnect(accountId, identity.userId, input.token);
    if (!result.ok) return problem(result.status, result.code, result.message);
    return json("verified" in result && "via" in result ? { agent: result.agent, verified: result.verified, via: result.via } : { agent: result.agent });
  }
  if (route === "DELETE /v1/computer/agent/claude") {
    await computer.agentDisconnect(accountId, identity.userId);
    return new Response(null, { status: 204 });
  }
  if (route === "POST /v1/computer/agent/claude/resume") return json({ agent: await computer.agentResume(accountId, identity.userId) });
  // Work 082: the Codex CLI's auth.json, as a string or as the object itself. Never logged, never echoed.
  if (route === "PUT /v1/computer/agent/codex") {
    const input = await agentBody(request, CODEX_BODY_MAX_BYTES);
    if (input instanceof Response) return input;
    const authJson = input.authJson && typeof input.authJson === "object" ? JSON.stringify(input.authJson) : input.authJson;
    const result = await computer.agentConnectCodex(accountId, identity.userId, authJson);
    if (!result.ok) return problem(result.status, result.code, result.message);
    return json({ agent: result.agent });
  }
  if (route === "DELETE /v1/computer/agent/codex") {
    await computer.agentDisconnectCodex(accountId, identity.userId);
    return new Response(null, { status: 204 });
  }
  // Work 082, CLI connect: the code goes to the person's browser only; never logged. Work 083: or a link code.
  if (route === "POST /v1/computer/agent/connect-code") {
    const input = await agentBody(request);
    if (input instanceof Response) return input;
    const purpose = input.purpose ?? "connect";
    if (purpose === "claude_plan") {
      const result = await computer.agentClaudePlanCode(accountId, identity.userId, input.label, input.replaceId);
      if (!result.ok) return problem(result.status, result.code, result.message);
      return json({ code: result.code, expiresAt: new Date(result.expiresAt).toISOString(), receipt: result.receipt });
    }
    if (purpose !== "connect" && purpose !== "link") return problem(400, "invalid_request", "Unknown connect code purpose");
    const result = await computer.agentConnectCode(accountId, identity.userId, purpose);
    if (!result.ok) return problem(result.status, result.code, result.message);
    return json({ code: result.code, expiresAt: new Date(result.expiresAt).toISOString() });
  }
  if (route === "PUT /v1/computer/agent/choice") {
    const input = await agentBody(request);
    if (input instanceof Response) return input;
    const choice = input.choice;
    if (typeof choice !== "string" || !(AGENT_CHOICES as readonly string[]).includes(choice)) {
      return problem(400, "invalid_request", "choice must be one of claude, codex, credits");
    }
    return json({ agent: await computer.agentChoose(accountId, identity.userId, choice as AgentChoice) });
  }

  // Work 080: a Connect link from a Slack thread's Grant button. A person's own sign-in only, never an API key:
  // the link is bound to the first dashboard user who opens it, and the grant is of their own connection.
  if (route === "POST /v1/computer/connection-link" || route === "POST /v1/computer/connection-link/grant") {
    if (identity.apiKey || identity.principal) return problem(403, "forbidden", "Open the link in the dashboard");
    const input = await agentBody(request);
    if (input instanceof Response) return input;
    if (typeof input.link !== "string" || !input.link || input.link.length > 100) return problem(400, "invalid_request", "link is required");
    if (route === "POST /v1/computer/connection-link") {
      const r = await computer.connectionLinkView(accountId, identity.userId, identity.userEmail, input.link);
      return r.ok ? json(r.view) : problem(r.status, "computer_connection_link", r.error);
    }
    if (typeof input.connectionId !== "string" || !input.connectionId) return problem(400, "invalid_request", "connectionId is required");
    if (input.scope !== "session" && input.scope !== "user") return problem(400, "invalid_request", "scope must be session or user");
    const r = await computer.connectionLinkGrant(accountId, identity.userId, identity.userEmail, input.link, input.connectionId, input.scope);
    return r.ok ? json({ granted: true }) : problem(r.status, "computer_connection_link", r.error);
  }

  // The org's model keys and fallbacks are reached through their own api-edge families, not the API's table, so the
  // key's scopes are read here: listing needs sessions:read, changing sessions:write, as for service connections.
  if (route.startsWith("GET /v1/computer/model-key") || /^(PUT|DELETE) \/v1\/computer\/model-key\//.test(route) || fallbackRoute) {
    const scope = route.startsWith("GET ") ? "sessions:read" : "sessions:write";
    if (identity.ocPrincipal && !identity.ocPrincipal.scopes.includes(scope)) {
      return problem(403, "forbidden", `This key does not have the ${scope} scope.`);
    }
  }

  // The organization's API keys (org-model-key.ts), one per provider: every member sees whether each is set and
  // its last four characters; only an admin sets or clears one. The key is in the request body only: never logged,
  // never echoed. An admin's API key (the CLI's) may write too; the computer's own key never does (project keys
  // are refused above).
  if (route === "GET /v1/computer/model-key") return json({ keys: await computer.orgModelKeyView(accountId) });
  const keyRoute = /^(PUT|DELETE) \/v1\/computer\/model-key\/(anthropic|openai)$/.exec(route);
  if (keyRoute) {
    const provider = keyRoute[2] as "anthropic" | "openai";
    // An admin per the edge assertion, or the operator of a development or self-hosted deployment; the computer refuses anyone else.
    const admin = (identity.role === "admin" || identity.ocPrincipal?.admin === true) && !identity.principal;
    if (keyRoute[1] === "DELETE") {
      const cleared = await computer.clearOrgModelKey(accountId, admin, provider);
      return cleared.ok ? new Response(null, { status: 204 }) : problem(cleared.status, cleared.code, cleared.message);
    }
    const input = await agentBody(request);
    if (input instanceof Response) return input;
    const result = await computer.setOrgModelKey(accountId, admin, input.key, provider, identity.userName ?? identity.userEmail);
    return result.ok ? json({ key: result.key }) : problem(result.status, result.code, result.message);
  }

  // The organization's fallbacks (work 164; org-model-key.ts, org-fallbacks.ts): every member reads the lists,
  // an admin changes them. Values travel in request bodies only: never logged, never echoed.
  if (fallbackRoute) {
    const [, method, provider, order, id] = fallbackRoute as unknown as [string, string, OrgKeyProvider | undefined, string | undefined, string | undefined];
    const admin = (identity.role === "admin" || identity.ocPrincipal?.admin === true) && !identity.principal;
    // `canManage`: whether this caller may change them, so the dashboard shows the controls to admins only.
    if (method === "GET") {
      const [fallbacks, connect] = await Promise.all([computer.orgFallbacksView(accountId), computer.orgFallbackCodes()]);
      return json({ fallbacks, canManage: admin, connect });
    }
    if (method === "DELETE") {
      const removed = await computer.removeOrgFallback(accountId, admin, id!);
      return removed.ok ? new Response(null, { status: 204 }) : problem(removed.status, removed.code, removed.message);
    }
    const input = await agentBody(request);
    if (input instanceof Response) return input;
    if (order === "/connect-code") {
      const result = await computer.orgFallbackConnectCode(accountId, admin, identity.userId, provider!, input.label, identity.userName ?? identity.userEmail);
      if (!result.ok) return problem(result.status, result.code, result.message);
      return json({ code: result.code, expiresAt: new Date(result.expiresAt).toISOString() });
    }
    if (order) {
      const result = await computer.reorderOrgFallbacks(accountId, admin, provider!, input.ids);
      return result.ok ? json({ fallbacks: result.fallbacks }) : problem(result.status, result.code, result.message);
    }
    if (method === "PATCH") {
      const result = await computer.renameOrgFallback(accountId, admin, id!, input.label);
      return result.ok ? json({ fallback: result.fallback }) : problem(result.status, result.code, result.message);
    }
    if (input.kind !== "api_key" && input.kind !== "subscription") return problem(400, "invalid_request", "kind must be api_key or subscription");
    const result = await computer.addOrgFallback(accountId, admin, provider!, { kind: input.kind, label: input.label, key: input.key }, identity.userName ?? identity.userEmail);
    return result.ok ? json({ fallback: result.fallback }, 201) : problem(result.status, result.code, result.message);
  }

  if (route === "POST /v1/computer") {
    const reply = await computer.ensureComputer(accountId);
    if (reply.status === 503) {
      console.error(JSON.stringify({ level: "error", event: "computer.not_configured", message: reply.error }));
      return problem(503, "computer_not_configured", "Computers are not available yet");
    }
    if (reply.status === 409 && /being deleted/.test(reply.error ?? "")) {
      return problem(409, "computer_busy", "The computer is being deleted; try again when it is gone");
    }
    if (reply.status === 402) return problem(402, "plan_required", reply.error ?? "Connect your Claude or ChatGPT plan first");
    if (reply.status >= 400) {
      console.error(JSON.stringify({ level: "error", event: "computer.create_failed", status: reply.status, message: reply.error }));
      return problem(503, "computer_unavailable", "The computer cannot be started right now");
    }
    return json(await body(env, accountId, identity.userId), reply.status === 202 ? 202 : 200);
  }

  if (route === "GET /v1/computer/sessions") return json({ sessions: await computer.sessions(accountId) });

  return null;
}
