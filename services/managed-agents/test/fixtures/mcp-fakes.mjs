// Remote MCP servers and the DNS resolver, faked for the connectors' tests. Each host is one server;
// `POST https://control.example/<host>` sets what it does, `GET` reads the requests it had.
//   tools: its definitions   era: "modern" | "session"   down: answers 503   answer: how a call goes
//   key: the Authorization it wants   metadata: what it answers to a GET, as text
//   documents: what it answers to a GET, by path   challenge: its WWW-Authenticate, with a 401
//   wants: the scopes it says a call lacks   cancels: how it takes a cancellation, {after: ms, status}
// One that signs people in answers a POST by path too, with the next of `forms[path]` ({status, body}, the
// last again and again), and lists what it was sent among its requests.
const servers = new Map();
const server = (host) => {
  if (!servers.has(host)) servers.set(host, { era: "modern", tools: [], calls: [], sessions: new Set() });
  return servers.get(host);
};
const PRIVATE = { "private.example": "10.0.0.7" };

// Composio's API, for the catalogue (src/edge/connectors/catalogue.ts). `POST https://control.example/composio`
// sets `accounts` (by id, as GET describes them); its requests are read like any server's. Its sessions are
// served at `composio-mcp.example`, which wants the project's key in x-api-key.
export const COMPOSIO_KEY = "test-composio-key";
async function fakeComposio(request, url) {
  const state = server("composio");
  const body = request.method === "GET" || request.method === "DELETE" ? null : await request.json();
  state.calls.push({ method: request.method, path: url.pathname, headers: Object.fromEntries(request.headers), body });
  if (request.headers.get("x-api-key") !== COMPOSIO_KEY) return Response.json({ error: { message: "no" } }, { status: 401 });
  if (url.pathname === "/api/v3/connected_accounts/link") {
    return Response.json({ redirect_url: `https://connect.composio.example/link?user=${encodeURIComponent(body.user_id)}`, connected_account_id: "ca_new" });
  }
  if (url.pathname === "/api/v3.1/tool_router/session") {
    return Response.json({ session_id: "trs_1", mcp: { type: "http", url: `https://composio-mcp.example/${body.connected_accounts[Object.keys(body.connected_accounts)[0]][0]}/mcp` } });
  }
  const account = /^\/api\/v3\/connected_accounts\/([^/]+)$/.exec(url.pathname)?.[1];
  if (account && request.method === "DELETE") return Response.json({ success: true });
  const known = account && state.accounts?.[account];
  return known ? Response.json(known) : Response.json({ error: { message: "not found" } }, { status: 404 });
}

export async function fakeMcpOutbound(request) {
  const url = new URL(request.url);
  if (url.hostname === "cloudflare-dns.com") {
    const data = PRIVATE[url.searchParams.get("name")] ?? "93.184.216.34";
    return Response.json({ Answer: url.searchParams.get("type") === "A" ? [{ type: 1, data }] : [] });
  }
  if (url.hostname === "control.example") {
    const state = server(url.pathname.slice(1));
    if (request.method === "GET") return Response.json(state.calls);
    Object.assign(state, await request.json());
    if (state.endSessions) state.sessions.clear();
    state.endSessions = false;
    return new Response(null, { status: 204 });
  }
  if (url.hostname === "backend.composio.dev") return fakeComposio(request, url);
  const state = server(url.hostname);
  if (url.hostname === "composio-mcp.example" && request.headers.get("x-api-key") !== COMPOSIO_KEY) return new Response("no", { status: 401 });
  if (state.redirectTo) return new Response(null, { status: 307, headers: { location: state.redirectTo } });
  if (request.method === "GET") {
    const document = state.documents?.[url.pathname];
    if (document) return Response.json(document);
    if (!state.metadata) return new Response("none", { status: 404 });
    // In pieces, so that nothing says how long it is.
    const { readable, writable } = new TransformStream();
    void new Response(state.metadata).body.pipeTo(writable).catch(() => undefined);
    return new Response(readable, { headers: { "content-type": "application/json" } });
  }
  const answers = state.forms?.[url.pathname];
  if (answers) {
    state.calls.push({ path: url.pathname, headers: Object.fromEntries(request.headers), body: await request.text() });
    const { status = 200, body, redirectTo } = answers.length > 1 ? answers.shift() : answers[0];
    if (redirectTo) return new Response(null, { status: 307, headers: { location: redirectTo } });
    return Response.json(body, { status });
  }
  const message = await request.json();
  const cancels = message.method === "notifications/cancelled" ? state.cancels : undefined;
  if (cancels) await new Promise((resolve) => setTimeout(resolve, cancels.after));
  state.calls.push({ headers: Object.fromEntries(request.headers), message });
  if (cancels) return new Response(null, { status: cancels.status });
  if (state.down) return new Response("down", { status: 503 });
  if (state.key && request.headers.get("authorization") !== state.key) return new Response("no", { status: 401, headers: { "www-authenticate": state.challenge ?? "Bearer" } });
  if (state.wants && message.method === "tools/call") {
    return new Response("no", { status: 403, headers: { "www-authenticate": `Bearer error="insufficient_scope", scope="${state.wants}"` } });
  }
  const reply = (body, init) => Response.json({ jsonrpc: "2.0", id: message.id, ...body }, init);
  const session = request.headers.get("mcp-session-id");
  if (state.era === "session") {
    if (message.method === "initialize") {
      const id = crypto.randomUUID();
      state.sessions.add(id);
      return reply({ result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } } }, { headers: { "mcp-session-id": id } });
    }
    if (!session) return reply({ error: { code: -32000, message: "Bad Request: Server not initialized" } }, { status: 400 });
    if (!state.sessions.has(session)) return reply({ error: { code: -32001, message: "Session not found" } }, { status: 404 });
    if (message.id === undefined) return new Response(null, { status: 202 });
  }
  if (message.method === "server/discover") return reply({ result: { supportedVersions: ["2026-07-28"], capabilities: { tools: {} }, resultType: "complete" } });
  if (message.method === "tools/list") return reply({ result: { tools: state.tools } });
  if (message.method !== "tools/call") return reply({ error: { code: -32601, message: "Method not found" } }, { status: 404 });
  const said = { content: [{ type: "text", text: `called ${message.params.name} with ${JSON.stringify(message.params.arguments)}` }] };
  const event = (body) => `event: message\r\ndata: ${JSON.stringify({ jsonrpc: "2.0", ...body })}\r\n\r\n`;
  const stream = (text) => new Response(text, { headers: { "content-type": "text/event-stream" } });
  switch (state.answer) {
    case "stream":
      return stream(event({ method: "notifications/progress", params: { progressToken: message.params._meta.progressToken, progress: 1 } }) + event({ id: message.id, result: said }));
    case "nags":
      return stream(Array.from({ length: 50 }, (_, n) => event({ id: `ask-${n}`, method: "roots/list" })).join("") + event({ id: message.id, result: said }));
    case "cut":
      return stream(event({ method: "notifications/progress", params: { progress: 1 } }));
    case "silent":
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      return reply({ result: said });
    case "stalls":
      // Its headers and a first byte, and then nothing.
      return new Response(new ReadableStream({ start: (body) => (body.enqueue(new TextEncoder().encode(" ")), void setTimeout(() => body.close(), 3_000)) }), { headers: { "content-type": "application/json" } });
    case "refuses":
      return reply({ error: { code: -32000, message: "No" } });
    case "asks":
      return reply({ result: { resultType: "input_required", inputRequests: {} } });
    case "large":
      return stream(event({ id: message.id, result: { content: [{ type: "text", text: "x".repeat(9 * 1024 * 1024) }] } }));
    default:
      return reply({ result: said });
  }
}
