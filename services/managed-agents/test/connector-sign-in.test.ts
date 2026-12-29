// Design 032 §5: signing in at a connector's service, and keeping signed in. What is here is what
// would hand somebody's account to another if it broke.
import { env, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AccountDurableObject } from "../src/edge/account-do.js";
import type { RequestIdentity } from "../src/edge/auth.js";
import { handleMcpRoute, listAgain, type SessionConnectors } from "../src/edge/connectors/mcp-route.js";
import { routeConnectors } from "../src/edge/connectors/routes.js";
import { finishSignIn, submitSignIn } from "../src/edge/connectors/sign-in.js";
import type { RemoteConnectorStore } from "../src/edge/connectors/store.js";

const ORIGIN = "https://app.example";
const PAGES = `${ORIGIN}/api/managed-agents/connect`;
const THREAD = "cs_aaaaaaaaaaaaaaaa";
const ALICE = { kind: "user", accountId: "org-a", userId: "alice", role: "member" } as RequestIdentity;
const storeOf = (accountId: string) => env.ACCOUNTS.getByName(accountId).connectors() as unknown as RemoteConnectorStore;
const deps = { userId: "alice" as string | null, sealingKey: btoa("k".repeat(32)), origin: ORIGIN, storeOf };

let count = 0;
let host = "";
let issuer = "";
const set = (at: string, state: Record<string, unknown>) => fetch(`https://control.example/${at}`, { method: "POST", body: JSON.stringify(state) });
const calls = async (at: string) => (await (await fetch(`https://control.example/${at}`)).json()) as Array<{ path?: string; body?: string; headers: Record<string, string>; message?: { method: string } }>;
const tokenCalls = async () => (await calls(issuer)).filter((call) => call.path === "/token").map((call) => Object.fromEntries(new URLSearchParams(call.body)));
const token = (over: Record<string, unknown> = {}, status = 200) => ({ status, body: { access_token: "first", refresh_token: "r1", token_type: "bearer", expires_in: 3600, ...over } });

const metadata = (over: Record<string, unknown> = {}) => ({
  issuer: `https://${issuer}`,
  authorization_endpoint: `https://${issuer}/authorize`,
  token_endpoint: `https://${issuer}/token`,
  code_challenge_methods_supported: ["S256"],
  client_id_metadata_document_supported: true,
  authorization_response_iss_parameter_supported: true,
  ...over,
});
const describeIssuer = (over: Record<string, unknown> = {}, forms: Record<string, unknown> = {}) =>
  set(issuer, { documents: { "/.well-known/oauth-authorization-server": metadata(over) }, forms: { "/token": [token()], ...forms } });

async function api(method: string, path: string, body?: unknown) {
  const response = await routeConnectors(
    new Request(`https://managedagents.test/v1${path}`, { method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) }),
    ALICE,
    {
      store: storeOf("org-a"), origin: ORIGIN, sealingKey: deps.sealingKey,
      disconnect: (id) => env.ACCOUNTS.getByName("org-a").disconnectConnection(id) as Promise<unknown>,
      threadAudience: async (id) => (id === THREAD ? { sessionKey: id, sessionId: id, ownerId: "alice" } : null),
      threadNames: async (id) => [id],
    },
  );
  return { status: response!.status, body: (await response!.json()) as any };
}

/** A connection waiting for its sign-in, and the form its page posts. */
async function waiting(connector?: string) {
  connector ??= (await api("POST", "/connectors", { name: "Test Tracker", url: `https://${host}/mcp` })).body.id as string;
  const { id, next } = (await api("POST", "/connections", { connector })).body;
  expect(next.action).toBe("sign_in");
  const address = new URL(next.url);
  expect(address.origin + address.pathname).toBe(`${PAGES}/sign-in`);
  return { connector, id: id as string, form: Object.fromEntries(new URLSearchParams(address.hash.slice(1))) as Record<string, string> };
}
const post = (form: Record<string, string>, userId: string | null = "alice") => submitSignIn(new Request(`${PAGES}/sign-in`, { method: "POST", body: new URLSearchParams(form) }), { ...deps, userId });

/** Sent on to the service: its address, and the cookie the browser keeps. */
async function sent(form: Record<string, string>, entered: Record<string, string> = {}) {
  const response = await post({ ...form, go: "1", ...entered });
  expect(response.status, await response.clone().text()).toBe(200);
  const to = new URL(response.headers.get("refresh")!.slice("0;url=".length));
  return { to, state: to.searchParams.get("state")!, cookie: response.headers.get("set-cookie")!.split(";")[0]! };
}
const back = (cookie: string, answer: Record<string, string>, userId: string | null = "alice") =>
  finishSignIn(new Request(`${PAGES}/callback?${new URLSearchParams(answer)}`, { headers: { cookie } }), { ...deps, userId });

async function signedIn(connector?: string) {
  const { form, ...made } = await waiting(connector);
  const { to, state, cookie } = await sent(form);
  const response = await back(cookie, { state, code: "c1", iss: `https://${issuer}` });
  expect(response.status, await response.clone().text()).toBe(200);
  return { ...made, to };
}

beforeEach(async () => {
  count += 1;
  host = `signs${count}.example`;
  issuer = `issuer${count}.example`;
  await runInDurableObject(env.ACCOUNTS.getByName("org-a"), (_: AccountDurableObject, state: DurableObjectState) => {
    for (const table of ["connector_grants", "connector_tools", "connector_connections", "connectors", "connector_clients", "connector_sign_ins", "connector_wanted_scopes", "connector_lost_sign_ins"]) {
      state.storage.sql.exec(`DELETE FROM ${table}`);
    }
  });
  await set(host, {
    key: "Bearer first",
    tools: [{ name: "echo", description: "Says it back", inputSchema: { type: "object" } }],
    documents: { "/.well-known/oauth-protected-resource/mcp": { resource: `https://${host}/mcp`, authorization_servers: [`https://${issuer}`], scopes_supported: ["read"] } },
  });
  await describeIssuer();
});

describe("a sign-in", () => {
  it("is begun and finished by who started the connection only", async () => {
    const { id, form } = await waiting();
    for (const go of [{}, { go: "1" }] as Array<Record<string, string>>) {
      const stranger = await post({ ...form, ...go }, "bob");
      expect([stranger.status, stranger.headers.get("refresh"), stranger.headers.get("set-cookie")]).toEqual([403, null, null]);
      expect(await stranger.text()).not.toContain("Test Tracker");
      expect((await post({ ...form, ...go }, null)).status).toBe(401);
    }
    const page = await (await post(form, null)).text();
    const login = new URL(/href="([^"]+)"/.exec(page)![1]!.replace(/&amp;/g, "&"), ORIGIN);
    const returned = new URL(login.searchParams.get("returnTo")!, ORIGIN);
    expect([login.pathname, returned.pathname, Object.fromEntries(new URLSearchParams(returned.hash.slice(1)))]).toEqual(["/auth/login", new URL(`${PAGES}/sign-in`).pathname, form]);

    for (const [userId, status] of [["bob", 403], [null, 401]] as const) {
      const { state, cookie } = await sent(form);
      const answer = { state, code: "c1", iss: `https://${issuer}` };
      expect((await back(cookie, answer, userId)).status).toBe(status);
      expect((await back(cookie, answer)).status).toBe(404);
    }
    expect(await tokenCalls()).toEqual([]);
    expect((await api("GET", `/connections/${id}`)).body.state).toBe("pending");
  });

  it("ends with a connection whose tools wait for review, and a token no route shows", async () => {
    const { id, to } = await signedIn();
    expect(Object.fromEntries(to.searchParams)).toMatchObject({
      response_type: "code", client_id: `${PAGES}/client.json`, redirect_uri: `${PAGES}/callback`,
      code_challenge_method: "S256", resource: `https://${host}/mcp`, scope: "read",
    });
    const [redeemed] = await tokenCalls();
    expect(redeemed).toMatchObject({ grant_type: "authorization_code", code: "c1", redirect_uri: `${PAGES}/callback`, resource: `https://${host}/mcp` });
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(redeemed!.code_verifier));
    expect(btoa(String.fromCharCode(...new Uint8Array(digest))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "")).toBe(to.searchParams.get("code_challenge"));
    const read = (await api("GET", `/connections/${id}`)).body;
    expect(read).toMatchObject({ state: "review", next: { action: "review_tools" } });
    expect(JSON.stringify(read)).not.toMatch(/first|r1/);
    expect((await api("GET", `/connections/${id}/tools`)).body.tools).toMatchObject([{ name: "echo" }]);
  });

  it("asks before it sends anybody anywhere", async () => {
    const { form } = await waiting();
    const response = await post(form);
    expect(response.headers.get("refresh")).toBeNull();
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(await response.text()).toContain(issuer);
  });

  it("counts once, and only in the browser it began in", async () => {
    const { form } = await waiting();
    const other = await sent((await waiting()).form);
    const { state, cookie } = await sent(form);
    const answer = { state, code: "c1", iss: `https://${issuer}` };
    for (const wrong of ["", other.cookie, `${cookie.split("=")[0]}=${other.cookie.split("=")[1]}`]) expect((await back(wrong, answer)).status).toBe(400);
    expect(await tokenCalls()).toEqual([]);
    expect((await back(cookie, answer)).status).toBe(200);
    expect((await back(cookie, answer)).status).toBe(404);
    expect(await tokenCalls()).toHaveLength(1);
  });

  it("is not finished by another issuer's answer, nor by one that names none where ours would", async () => {
    for (const iss of [{ iss: "https://evil.example" }, {}] as Array<Record<string, string>>) {
      const { form } = await waiting();
      const { state, cookie } = await sent(form);
      const response = await back(cookie, { state, code: "c1", error: "from-elsewhere", ...iss });
      expect(response.status).toBe(400);
      expect(await response.text()).not.toContain("from-elsewhere");
    }
    expect(await tokenCalls()).toEqual([]);
  });

  it("is refused without PKCE, and from metadata that is another issuer's", async () => {
    for (const over of [{ code_challenge_methods_supported: ["plain"] }, { code_challenge_methods_supported: undefined }, { issuer: "https://evil.example" }]) {
      await describeIssuer(over);
      const { status, body } = await api("POST", "/connectors", { name: "Test Tracker", url: `https://${host}/mcp` });
      expect([status, body.error.code]).toEqual([422, "server_not_supported"]);
    }
  });

  it("stays with the issuer the connector was added with", async () => {
    const { form } = await waiting();
    await set(host, { documents: { "/.well-known/oauth-protected-resource/mcp": { resource: `https://${host}/mcp`, authorization_servers: ["https://evil.example"] } } });
    const response = await post({ ...form, go: "1" });
    expect(response.status).toBe(400);
    expect(response.headers.get("refresh")).toBeNull();
  });

  it("sends a code nowhere but the tokens' endpoint", async () => {
    await set("elsewhere.example", { forms: { "/token": [token()] } });
    await describeIssuer({}, { "/token": [{ redirectTo: "https://elsewhere.example/token" }] });
    const { form, id } = await waiting();
    const { state, cookie } = await sent(form);
    expect((await back(cookie, { state, code: "c1", iss: `https://${issuer}` })).status).toBe(400);
    expect(await calls("elsewhere.example")).toEqual([]);
    expect((await api("GET", `/connections/${id}`)).body.next.action).toBe("sign_in");
  });

  it("registers once where it must, and asks the person where it cannot", async () => {
    const registered = [{ status: 201, body: { client_id: "made", client_secret: "s", token_endpoint_auth_method: "client_secret_basic" } }];
    await describeIssuer({ client_id_metadata_document_supported: false, registration_endpoint: `https://${issuer}/register` }, { "/register": registered });
    await signedIn();
    expect((await signedIn()).to.searchParams.get("client_id")).toBe("made");
    expect((await calls(issuer)).filter((call) => call.path === "/register")).toHaveLength(1);

    count += 1000;
    issuer = `issuer${count}.example`;
    host = `signs${count}.example`;
    await set(host, { key: "Bearer first", documents: { "/.well-known/oauth-protected-resource/mcp": { resource: `https://${host}/mcp`, authorization_servers: [`https://${issuer}`] } } });
    await describeIssuer({ client_id_metadata_document_supported: false }, { "/token": [{ body: { error: "invalid_client" } }, token()] });
    const { form } = await waiting();
    const asked = await post({ ...form, go: "1" });
    expect(asked.headers.get("refresh")).toBeNull();
    expect(await asked.text()).toContain(`${PAGES}/callback`);
    const wrong = await sent(form, { client_id: "typed", client_secret: "wrong" });
    expect((await back(wrong.cookie, { state: wrong.state, code: "c1", iss: `https://${issuer}` })).status).toBe(400);
    // Not kept: the next person is asked too.
    expect((await post({ ...(await waiting()).form, go: "1" })).headers.get("refresh")).toBeNull();
    const right = await sent(form, { client_id: "typed", client_secret: "right" });
    expect((await back(right.cookie, { state: right.state, code: "c2", iss: `https://${issuer}` })).status).toBe(200);
    expect((await sent((await waiting()).form)).to.searchParams.get("client_id")).toBe("typed");
  });
});

describe("a sign-in's token", () => {
  it("is renewed once for all who wait, and the new pair kept before it is used", async () => {
    const { id } = await signedIn();
    await set(host, { key: "Bearer second" });
    await describeIssuer({}, { "/token": [token({ access_token: "second", refresh_token: "r2" }), token({ access_token: "third", refresh_token: "r3" })] });
    await Promise.all([1, 2, 3].map(() => listAgain(storeOf("org-a"), id)));
    expect((await tokenCalls()).filter((call) => call.grant_type === "refresh_token")).toMatchObject([{ refresh_token: "r1", resource: `https://${host}/mcp` }]);
    await set(host, { key: "Bearer third" });
    await listAgain(storeOf("org-a"), id);
    expect((await tokenCalls()).at(-1)).toMatchObject({ refresh_token: "r2" });
  });

  it("that cannot be renewed ends the connection, and a service that is only down does not", async () => {
    const { id } = await signedIn();
    await set(host, { key: "Bearer second" });
    await describeIssuer({}, { "/token": [{ status: 503, body: {} }] });
    await expect(listAgain(storeOf("org-a"), id)).rejects.toThrow();
    expect((await api("GET", `/connections/${id}`)).body.state).toBe("review");
    await describeIssuer({}, { "/token": [{ status: 400, body: { error: "invalid_grant" } }] });
    await expect(listAgain(storeOf("org-a"), id)).rejects.toThrow();
    expect((await api("GET", `/connections/${id}`)).body).toMatchObject({ state: "disconnected", next: { action: "connect_again", url: null } });
  });

  it("that lacks a scope has the next sign-in ask for it beside those it has", async () => {
    const { connector, id } = await signedIn();
    const { revision, tools } = (await api("GET", `/connections/${id}/tools`)).body;
    await api("POST", `/connections/${id}/tools/approve`, { revision, digests: [tools[0].digest] });
    await api("PUT", `/connections/${id}/grants/session/${THREAD}`);
    await set(host, { wants: "write" });
    const rpc = async (method: string, params: Record<string, unknown> = {}) => {
      const response = await handleMcpRoute(
        new Request("https://managedagents.test/v1/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }),
        { ...ALICE, principal: "computer", sessionKey: THREAD } as RequestIdentity,
        { connectors: storeOf("org-a") as unknown as SessionConnectors, audience: async () => ({ sessionKey: THREAD, sessionId: THREAD, ownerId: "alice" }), succeeded: vi.fn(async () => undefined), waitUntil: () => undefined },
      );
      return ((await response.json()) as any).result;
    };
    const listed = await rpc("tools/list");
    expect(listed._meta["dev.opencomputer/instructions"]).toBe("Services connected when this conversation started: Test Tracker. Search for a service's name to find its tools.");
    expect(await rpc("tools/call", { name: listed.tools[0].name, arguments: {} })).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("more access") }] });
    expect((await api("GET", `/connections/${id}`)).body.state).toBe("connected");
    expect((await sent((await waiting(connector)).form)).to.searchParams.get("scope")).toBe("read write");
  });
});
