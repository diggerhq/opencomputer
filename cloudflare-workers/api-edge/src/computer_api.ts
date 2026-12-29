// The computer's session API (serverless-agents-ws work 084): the public
// `/api/managed-agents/computer/*` routes, for API keys and dashboard
// sessions. Blue serves them at `/v1/computer/*` and already speaks the
// public contract (objects, errors, `Server-Timing`) and owns its route
// table and scopes, so the edge asserts who is calling, bills, and streams
// every `/computer/*` call both ways as it came: no body is rebuilt or
// buffered (long-polls hold for up to 60 s).
//
// Workspace files are the exception: `…/workspace/{archive,file,files}` go
// to the wire Worker, which checks the key itself, rather than through blue.
//
// This sits beside the dashboard surface in ./computer.ts, which keeps its
// own mount (`/api/dashboard/managed-agents/computer…`) and shaping.

import { computerEnabledFor } from "./computer";
import type { ManagedAgentsEnv } from "./managed_agents";
import type { RouteFamily } from "./route_family";

export const COMPUTER_API_PREFIX = "/api/managed-agents/computer";
const DEFAULT_WIRE_HTTP_URL = "https://wire.opencomputer.dev";

const COMPUTER_ROUTE = /^\/computer(?:\/|$)/;

// One path segment: an id (`cs_…`, `tn_…`, `ak_…`, a client-chosen session
// id, a foreign `toolu_…`) or a secret name. No dots first, no slashes, no
// percent-escapes, so nothing reaches blue that it would read as another path.
const SEG = "[A-Za-z0-9_][A-Za-z0-9._~:-]{0,199}";

/** The socket of tracks and threads (spec 38), relative to the mount. */
export const COMPUTER_LIVE_SUFFIX = "/computer/live";
export const LIVE_SUBPROTOCOL = "oc.live.v1";
const BEARER_SUBPROTOCOL = "oc.bearer.";

/**
 * What a `/live` upgrade offers (spec 18.7, 38): whether it asks for
 * `oc.live.v1`, and the token of an `oc.bearer.<token>` subprotocol, the only
 * place a browser can put one.
 */
export function liveOffer(request: Request): { live: boolean; token: string | null } {
  const offered = (request.headers.get("sec-websocket-protocol") ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  const bearer = offered.find((value) => value.startsWith(BEARER_SUBPROTOCOL));
  return {
    live: offered.includes(LIVE_SUBPROTOCOL),
    token: bearer ? bearer.slice(BEARER_SUBPROTOCOL.length) || null : null,
  };
}

const WORKSPACE_ROUTE = new RegExp(
  `^/computer/sessions/(${SEG})/workspace/(archive|file|files)$`,
);

/** The workspace routes the wire Worker serves, with their methods. */
export function computerWorkspaceRoute(
  method: string,
  suffix: string,
): { sessionID: string; op: string } | null {
  const match = WORKSPACE_ROUTE.exec(suffix);
  if (!match) return null;
  const [, sessionID, op] = match;
  if (method === "GET" || (method === "PUT" && op === "archive")) {
    return { sessionID, op };
  }
  return null;
}

// ── errors and request ids ───────────────────────────────────────────────

const CROCKFORD = "0123456789abcdefghjkmnpqrstvwxyz";

/** `req_` + 16 lowercase Crockford base32 characters, as blue mints them. */
export function newRequestID(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let id = "req_";
  for (const byte of bytes) id += CROCKFORD[byte & 31];
  return id;
}

// A caller's own request id, echoed when it is a plain token.
const CLIENT_REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;

function clientRequestID(request: Request): string | null {
  const value = request.headers.get("x-request-id");
  return value && CLIENT_REQUEST_ID.test(value) ? value : null;
}

/** An edge-made error in the documented shape (docs/api/reference/errors.mdx). */
export function computerApiError(
  request: Request,
  status: number,
  code: string,
  message: string,
  extra: Record<string, unknown> = {},
): Response {
  const requestId = clientRequestID(request) ?? newRequestID();
  return Response.json(
    {
      error: {
        code,
        message,
        requestId,
        retryable: status === 429 || status >= 500,
        ...extra,
      },
    },
    {
      status,
      headers: { "x-request-id": requestId, "cache-control": "no-store" },
    },
  );
}

// ── streaming pass-through ───────────────────────────────────────────────

/** Request headers the computer API reads, beyond the proxy's own. */
const API_REQUEST_HEADERS = [
  "user-agent",
  "if-none-match",
  // Tracks and threads (spec 34.2): the trace and the principal the client is
  // built for.
  "x-oc-trace",
  "x-oc-principal",
  // Where a runner's tool call is in its log (design 026 5.1). Org believes them only of an agent, about its own session.
  "x-oc-turn",
  "x-oc-call",
  "x-oc-seq",
];

/** Response headers passed back from blue. */
const API_RESPONSE_HEADERS = [
  "content-type",
  "content-length",
  "content-encoding",
  "cache-control",
  "server-timing",
  "x-request-id",
  "x-opc-latest",
  "retry-after",
  "etag",
  // Of a bot that was published, relative to the request.
  "location",
  // When the Work index last saw the branch head (work tracking 3.10), on 200 and 304.
  "work-as-of",
];

/** Request headers passed to the wire Worker, beside the caller's key. */
const WIRE_REQUEST_HEADERS = [
  "content-type",
  "content-encoding",
  "content-length",
  "idempotency-key",
  "if-none-match",
  "x-request-id",
  "user-agent",
  "accept",
  // The archive is compressed only when the caller asks for it.
  "accept-encoding",
];

/** Response headers passed back from the wire Worker. */
const WIRE_RESPONSE_HEADERS = [
  ...API_RESPONSE_HEADERS,
  "content-disposition",
];

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

function streamBack(upstream: Response, names: readonly string[]): Response {
  const headers = new Headers();
  for (const name of names) {
    const value = upstream.headers.get(name);
    if (value) headers.set(name, value);
  }
  // The runtime re-encodes a body it decoded when content-encoding is set,
  // so a length taken before that would be wrong.
  if (headers.has("content-encoding")) headers.delete("content-length");
  if (!headers.has("cache-control")) headers.set("cache-control", "no-store");
  return new Response(
    NULL_BODY_STATUSES.has(upstream.status) ? null : upstream.body,
    { status: upstream.status, statusText: upstream.statusText, headers },
  );
}

function upstreamUnavailable(request: Request, event: string, error: unknown) {
  console.error(
    JSON.stringify({
      level: "error",
      event,
      message: error instanceof Error ? error.message : String(error),
    }),
  );
  return computerApiError(
    request,
    502,
    "unavailable",
    "The computer API is temporarily unavailable. Try again shortly.",
  );
}

function hasBody(method: string): boolean {
  return method !== "GET" && method !== "HEAD";
}

export const computerApiFamily: RouteFamily = {
  owns: (suffix) => COMPUTER_ROUTE.test(suffix),
  // The workspace routes are allowed on the mount but never reach blue: the
  // index routes them to the wire Worker first (proxyComputerWorkspace).
  // Which routes exist, and the scope each needs, is managed-agents' route
  // table (services/managed-agents/src/http/api/route-table.ts), not ours.
  allows: (method, suffix) => !computerWorkspaceRoute(method, suffix),
  dashboardOnly: false,
  apiOnly: true,
  enabledFor: computerEnabledFor,
  // Unused: forward streams blue's contract body and errors back as they are.
  async shapeSuccess(_method, _suffix, upstream) {
    return upstream;
  },
  errorMessage: (_code, _status, _suffix, backendMessage) => backendMessage,
  async forward({ request, method, target, headers }) {
    for (const name of API_REQUEST_HEADERS) {
      const value = request.headers.get(name);
      if (value) headers.set(name, value);
    }
    // The caller's request id when it sent one; else blue mints a `req_` id
    // and returns it, rather than the edge's internal UUID.
    // Which contract the caller expects: `GET /computer/sessions` is the
    // dashboard's Slack-shaped list on the other mount, and a dashboard
    // session here carries no key claims to tell them apart. The proxy copies
    // only listed headers, so a client-sent value never reaches blue.
    headers.set("x-opencomputer-surface", "api");
    // Where the caller reached us: a store whose URLs are blue's own (the
    // self-host's attachments) hands them back on this origin.
    headers.set("x-opencomputer-public-origin", new URL(request.url).origin);
    const requestID = clientRequestID(request);
    if (requestID) headers.set("x-request-id", requestID);
    else headers.delete("x-request-id");
    // The Live upgrade: only `oc.live.v1` goes on, never the bearer token.
    // Live answers 101 echoing it, and the socket is returned as it is.
    const upgrade = target.pathname.endsWith(COMPUTER_LIVE_SUFFIX);
    if (upgrade) {
      headers.set("upgrade", "websocket");
      headers.set("sec-websocket-protocol", LIVE_SUBPROTOCOL);
    }
    const init: RequestInit = { method, headers, redirect: "manual" };
    if (hasBody(method)) init.body = request.body;
    try {
      const upstream = await fetch(target, init);
      if (upgrade && upstream.status === 101) return upstream;
      return streamBack(upstream, API_RESPONSE_HEADERS);
    } catch (error) {
      return upstreamUnavailable(request, "computer_api.upstream_failed", error);
    }
  },
};

/**
 * `…/sessions/{id}/workspace/{archive,file,files}` → the wire Worker's
 * `/v1/sessions/{id}/workspace/{op}`, with the caller's own key: the wire
 * Worker checks it against its KV as it does on an upgrade, so no assertion
 * is minted. Bodies stream both ways (archives are tar streams).
 */
export async function proxyComputerWorkspace(
  request: Request,
  env: Pick<ManagedAgentsEnv, "WIRE_HTTP_URL">,
  workspace: { sessionID: string; op: string },
): Promise<Response> {
  const base = (env.WIRE_HTTP_URL || DEFAULT_WIRE_HTTP_URL).replace(/\/+$/, "");
  const target = new URL(
    `${base}/v1/sessions/${encodeURIComponent(workspace.sessionID)}/workspace/${workspace.op}`,
  );
  target.search = new URL(request.url).search;
  if (target.protocol !== "https:" && target.hostname !== "localhost") {
    return computerApiError(
      request,
      503,
      "unavailable",
      "The computer API is temporarily unavailable. Try again shortly.",
    );
  }
  const headers = new Headers();
  for (const name of ["authorization", "x-api-key", ...WIRE_REQUEST_HEADERS]) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  const method = request.method.toUpperCase();
  const init: RequestInit = { method, headers, redirect: "manual" };
  if (hasBody(method)) init.body = request.body;
  try {
    return streamBack(await fetch(target, init), WIRE_RESPONSE_HEADERS);
  } catch (error) {
    return upstreamUnavailable(request, "computer_api.wire_failed", error);
  }
}

// ── CORS ─────────────────────────────────────────────────────────────────

const CORS_ALLOW_HEADERS =
  "authorization, content-type, idempotency-key, x-request-id, if-none-match, x-oc-trace, x-oc-principal";
const CORS_ALLOW_METHODS = "GET, POST, PATCH, PUT, DELETE";
const CORS_EXPOSE_HEADERS =
  "server-timing, x-request-id, x-opc-latest, retry-after, etag, location, work-as-of";

/**
 * Whether a browser origin may call the computer API: the edge's own origin
 * (the dashboard is served by this Worker) and any listed in
 * COMPUTER_API_CORS_ORIGINS.
 */
export function computerApiOriginAllowed(
  request: Request,
  env: Pick<ManagedAgentsEnv, "COMPUTER_API_CORS_ORIGINS">,
): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return false;
  if (origin === new URL(request.url).origin) return true;
  return (env.COMPUTER_API_CORS_ORIGINS ?? "")
    .split(",")
    .map((value) => value.trim().replace(/\/+$/, ""))
    .filter(Boolean)
    .includes(origin);
}

function corsHeaders(origin: string): Record<string, string> {
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-credentials": "true",
    vary: "Origin",
  };
}

/** The answer to a preflight on the computer API. */
export function computerApiPreflight(
  request: Request,
  env: Pick<ManagedAgentsEnv, "COMPUTER_API_CORS_ORIGINS">,
): Response {
  const origin = request.headers.get("origin");
  if (!origin || !computerApiOriginAllowed(request, env)) {
    return new Response(null, { status: 204, headers: { vary: "Origin" } });
  }
  return new Response(null, {
    status: 204,
    headers: {
      ...corsHeaders(origin),
      "access-control-allow-headers": CORS_ALLOW_HEADERS,
      "access-control-allow-methods": CORS_ALLOW_METHODS,
      "access-control-max-age": "600",
    },
  });
}

/** Adds the CORS answer for an allowed origin to a computer API response. */
export function withComputerApiCors(
  request: Request,
  env: Pick<ManagedAgentsEnv, "COMPUTER_API_CORS_ORIGINS">,
  response: Response,
): Response {
  const origin = request.headers.get("origin");
  if (!origin || !computerApiOriginAllowed(request, env)) return response;
  // A WebSocket or otherwise immutable response is returned as it is.
  if (response.status === 101) return response;
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(corsHeaders(origin))) {
    headers.set(name, value);
  }
  headers.set("access-control-expose-headers", CORS_EXPOSE_HEADERS);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

// ── credentials ──────────────────────────────────────────────────────────

/**
 * The API key a computer API request carries: `x-api-key` or
 * `Authorization: Bearer` (docs/api/authentication.mdx). Both present and
 * different is a 401, as documented.
 */
export function computerApiKey(
  request: Request,
): { key: string | null } | { conflict: true } {
  const header = request.headers.get("x-api-key");
  const authorization = request.headers.get("authorization");
  const bearer = authorization?.match(/^Bearer\s+(\S+)\s*$/i)?.[1] ?? null;
  if (header && bearer && header !== bearer) return { conflict: true };
  return { key: header || bearer };
}
