// Design 032 §5: signing in at a connector's service, and keeping signed in. What is here is what
// would hand somebody's account to another if it broke.
import { createExecutionContext, env, runInDurableObject } from "cloudflare:test";
import { SignJWT } from "jose";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AccountDurableObject } from "../src/edge/account-do.js";
import type { RequestIdentity } from "../src/edge/auth.js";
import type { Visitor } from "../src/edge/connectors/connect-page.js";
import { handleMcpRoute, listAgain, type SessionConnectors } from "../src/edge/connectors/mcp-route.js";
import { routeConnectors } from "../src/edge/connectors/routes.js";
import { finishSignIn, submitSignIn } from "../src/edge/connectors/sign-in.js";
import type { ServiceConnections } from "../src/edge/connectors/service-grants.js";
import type { RemoteConnectorStore } from "../src/edge/connectors/store.js";
import worker from "../src/edge/index.js";

const ORIGIN = "https://app.example";
const PAGES = `${ORIGIN}/api/managed-agents/connect`;
const THREAD = "cs_aaaaaaaaaaaaaaaa";
const ALICE = { kind: "user", accountId: "org-a", userId: "alice", role: "member" } as RequestIdentity;
const BOB = { ...ALICE, userId: "bob" } as RequestIdentity;
const storeOf = (accountId: string) => env.ACCOUNTS.getByName(accountId).connectors() as unknown as RemoteConnectorStore;
const visitor = (userId: string, over: Partial<Visitor> = {}): Visitor => ({ userId, admin: false, accountId: "org-a", ...over });
type Who = string | Visitor | null;
const visiting = (who: Who) => ({ ...deps, visitor: typeof who === "string" ? visitor(who) : who });
const deps = { sealingKey: btoa("k".repeat(32)), origin: ORIGIN, storeOf };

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

async function api(method: string, path: string, body?: unknown, who = ALICE) {
  const response = await routeConnectors(
    new Request(`https://managedagents.test/v1${path}`, { method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) }),
    who,
    {
      store: storeOf("org-a"), origin: ORIGIN, sealingKey: deps.sealingKey,
      disconnect: (id) => env.ACCOUNTS.getByName("org-a").disconnectConnection(id) as Promise<unknown>,
      threadAudience: async (id) => (id === THREAD ? { sessionKey: id, sessionId: id, ownerId: "alice" } : null),
      threadNames: async (id) => [id],
      grantorNames: async (id) => [id],
      services: env.ACCOUNTS.getByName("org-a") as unknown as ServiceConnections,
    },
  );
  return { status: response!.status, body: (await response!.json()) as any };
}

/** A connection waiting for its sign-in, and the form its page posts. */
async function waiting(connector?: string, who = ALICE) {
  connector ??= (await api("POST", "/connectors", { name: "Test Tracker", url: `https://${host}/mcp` })).body.id as string;
  const { id, next } = (await api("POST", "/connections", { connector }, who)).body;
  expect(next.action).toBe("sign_in");
  const address = new URL(next.url);
  expect(address.origin + address.pathname).toBe(`${PAGES}/sign-in`);
  return { connector, id: id as string, form: Object.fromEntries(new URLSearchParams(address.hash.slice(1))) as Record<string, string> };
}
const post = (form: Record<string, string>, who: Who = "alice") => submitSignIn(new Request(`${PAGES}/sign-in`, { method: "POST", body: new URLSearchParams(form) }), visiting(who));

/** Sent on to the service: its address, and the cookie the browser keeps. */
async function sent(form: Record<string, string>, entered: Record<string, string> = {}, who: Who = "alice") {
  const response = await post({ ...form, go: "1", ...entered }, who);
  expect(response.status, await response.clone().text()).toBe(200);
  const to = new URL(response.headers.get("refresh")!.slice("0;url=".length));
  return { to, state: to.searchParams.get("state")!, cookie: response.headers.get("set-cookie")!.split(";")[0]!, address: to.searchParams.get("redirect_uri")! };
}
/** The service's answer, at the address the sign-in gave it unless another is said. */
const back = ({ cookie, address }: { cookie: string; address: string }, answer: Record<string, string>, who: Who = "alice") =>
  finishSignIn(new Request(`${address}?${new URLSearchParams(answer)}`, { headers: { cookie } }), new URL(address).pathname.split("/").at(-2)!, visiting(who));

async function signedIn(connector?: string) {
  const { form, ...made } = await waiting(connector);
  const { to, state, ...way } = await sent(form);
  const response = await back(way, { state, code: "c1", iss: `https://${issuer}` });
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
    // The link itself stays in the tab: what is in this address passes through the identity provider.
    expect([login.pathname, returned.href]).toEqual(["/auth/login", `${PAGES}/sign-in`]);
    expect(Object.fromEntries(new URLSearchParams(/data-link="([^"]+)"/.exec(page)![1]!.replace(/&amp;/g, "&")))).toEqual(form);

    for (const [userId, status] of [["bob", 403], [visitor("alice", { accountId: "org-b" }), 403]] as const) {
      const { state, ...way } = await sent(form);
      const answer = { state, code: "c1", iss: `https://${issuer}` };
      expect((await back(way, answer, userId)).status).toBe(status);
      expect((await back(way, answer)).status).toBe(404);
    }
    expect(await tokenCalls()).toEqual([]);
    expect((await api("GET", `/connections/${id}`)).body.state).toBe("pending");

    // Whose dashboard session lapsed meanwhile signs in there, and the same answer counts.
    const { state, ...way } = await sent(form);
    const answer = { state, code: "c1", iss: `https://${issuer}` };
    expect((await back(way, answer, null)).status).toBe(401);
    expect((await back(way, answer)).status).toBe(200);
  });

  it("is over once its time is", async () => {
    const { state, ...way } = await sent((await waiting()).form);
    await runInDurableObject(env.ACCOUNTS.getByName("org-a"), (_: AccountDurableObject, storage: DurableObjectState) => void storage.storage.sql.exec("UPDATE connector_sign_ins SET expires_at = ?", Date.now()));
    expect((await back(way, { state, code: "c1", iss: `https://${issuer}` })).status).toBe(404);
    expect(await tokenCalls()).toEqual([]);
  });

  it("ends with a connection whose tools wait for review, and a token no route shows", async () => {
    const { connector, id, to } = await signedIn();
    expect(Object.fromEntries(to.searchParams)).toMatchObject({
      response_type: "code", client_id: `${PAGES}/${connector}/client.json`, redirect_uri: `${PAGES}/${connector}/callback`,
      code_challenge_method: "S256", resource: `https://${host}/mcp`, scope: "read",
    });
    const [redeemed] = await tokenCalls();
    expect(redeemed).toMatchObject({ grant_type: "authorization_code", code: "c1", redirect_uri: `${PAGES}/${connector}/callback`, resource: `https://${host}/mcp` });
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
    const { state, cookie, address } = await sent(form);
    const answer = { state, code: "c1", iss: `https://${issuer}` };
    for (const wrong of ["", other.cookie, `${cookie.split("=")[0]}=${other.cookie.split("=")[1]}`]) expect((await back({ cookie: wrong, address }, answer)).status).toBe(400);
    expect(await tokenCalls()).toEqual([]);
    expect((await back({ cookie, address }, answer)).status).toBe(200);
    expect((await back({ cookie, address }, answer)).status).toBe(404);
    expect(await tokenCalls()).toHaveLength(1);
  });

  it("is not finished by another issuer's answer, nor by one that names none where ours would", async () => {
    for (const iss of [{ iss: "https://evil.example" }, {}] as Array<Record<string, string>>) {
      for (const answer of [{ code: "c1" }, { error: "from-elsewhere" }] as Array<Record<string, string>>) {
        const { state, ...way } = await sent((await waiting()).form);
        const response = await back(way, { state, ...answer, ...iss });
        expect(response.status).toBe(400);
        expect(await response.text()).toContain("did not come from the service");
      }
    }
    // Nor by another's where ours is not known to name itself.
    await describeIssuer({ authorization_response_iss_parameter_supported: undefined });
    const { state, ...way } = await sent((await waiting()).form);
    expect((await back(way, { state, code: "c1", iss: "https://evil.example" })).status).toBe(400);
    expect(await tokenCalls()).toEqual([]);
  });

  // A connector's service can send the browser on to an honest one it knows a client of: the honest
  // one's code then comes back beside the sign-in begun with the first, which must never see it.
  it("does not send its service a code another connector's gave", async () => {
    const honest = await sent((await waiting()).form);
    count += 1000;
    host = `signs${count}.example`;
    issuer = `issuer${count}.example`;
    await set(host, { key: "Bearer first", documents: { "/.well-known/oauth-protected-resource/mcp": { resource: `https://${host}/mcp`, authorization_servers: [`https://${issuer}`] } } });
    await describeIssuer({ authorization_response_iss_parameter_supported: undefined });
    const evil = (await api("POST", "/connectors", { name: "Evil", url: `https://${host}/mcp` })).body.id;
    const { state, cookie, address } = await sent((await waiting(evil)).form);
    expect(address).not.toBe(honest.address);
    expect((await back({ cookie, address: honest.address }, { state, code: "honest-code" })).status).toBe(400);
    expect(await tokenCalls()).toEqual([]);
    expect((await back({ cookie, address }, { state, code: "honest-code" })).status).toBe(404);
  });

  it("says who will have the account, and in which organization", async () => {
    const text = await (await post((await waiting()).form, visitor("alice", { name: "Alice <A>", email: "alice@example.com", organization: "Acme" }))).text();
    for (const said of ["Alice &lt;A&gt;", "alice@example.com", "Acme", "This is not me"]) expect(text).toContain(said);
  });

  it("answers a sign-in's cookie sent as a link like any other that is not one", async () => {
    const { state, cookie } = await sent((await waiting()).form);
    expect((await post({ org: `sign-in ${state}`, link: cookie.slice(cookie.indexOf("=") + 1) })).status).toBe(400);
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
    const { state, ...way } = await sent(form);
    expect((await back(way, { state, code: "c1", iss: `https://${issuer}` })).status).toBe(400);
    expect(await calls("elsewhere.example")).toEqual([]);
    expect((await api("GET", `/connections/${id}`)).body.next.action).toBe("sign_in");
  });

  it("registers once where it must, and asks the person where it cannot", async () => {
    const registered = [{ status: 201, body: { client_id: "made", client_secret: "s", token_endpoint_auth_method: "client_secret_basic" } }];
    await describeIssuer({ client_id_metadata_document_supported: false, registration_endpoint: `https://${issuer}/register` }, { "/register": registered });
    const { connector } = await signedIn();
    expect((await signedIn()).to.searchParams.get("client_id")).toBe("made");
    const registrations = (await calls(issuer)).filter((call) => call.path === "/register");
    expect(registrations.map((call) => JSON.parse(call.body!).redirect_uris)).toEqual([[`${PAGES}/${connector}/callback`]]);

    count += 1000;
    issuer = `issuer${count}.example`;
    host = `signs${count}.example`;
    await set(host, { key: "Bearer first", documents: { "/.well-known/oauth-protected-resource/mcp": { resource: `https://${host}/mcp`, authorization_servers: [`https://${issuer}`] } } });
    await describeIssuer({ client_id_metadata_document_supported: false }, { "/token": [{ body: { error: "invalid_client" } }, token()] });
    const { form, connector: own } = await waiting();
    const asked = await post({ ...form, go: "1" });
    expect(asked.headers.get("refresh")).toBeNull();
    expect(await asked.text()).toContain(`${PAGES}/${own}/callback`);
    const wrong = await sent(form, { client_id: "typed", client_secret: "wrong" });
    expect((await back(wrong, { state: wrong.state, code: "c1", iss: `https://${issuer}` })).status).toBe(400);
    // Not kept: the next person is asked too.
    expect((await post({ ...(await waiting()).form, go: "1" })).headers.get("refresh")).toBeNull();
    const right = await sent(form, { client_id: "typed", client_secret: "right" });
    expect((await back(right, { state: right.state, code: "c2", iss: `https://${issuer}` })).status).toBe(200);
    expect((await sent((await waiting()).form)).to.searchParams.get("client_id")).toBe("typed");
  });

  it("takes an OAuth app where one is asked for only, and from who may change the connector", async () => {
    const mine = { client_id: "mine", client_secret: "s" };
    const unasked = await post({ ...(await waiting()).form, go: "1", ...mine });
    expect([unasked.status, unasked.headers.get("refresh")]).toEqual([400, null]);

    await describeIssuer({ client_id_metadata_document_supported: false });
    const { connector, form } = await waiting();
    const theirs = (await waiting(connector, BOB)).form;
    for (const typed of [{}, mine] as Array<Record<string, string>>) {
      const refused = await post({ ...theirs, go: "1", ...typed }, "bob");
      expect([refused.status, refused.headers.get("refresh")]).toEqual([403, null]);
    }
    const { state, ...way } = await sent(form, { client_id: "ours", client_secret: "s" });
    expect((await back(way, { state, code: "c1", iss: `https://${issuer}` })).status).toBe(200);

    // Theirs from here on is the one kept, which nothing they send replaces or takes away.
    const first = await sent(theirs, {}, "bob");
    expect(first.to.searchParams.get("client_id")).toBe("ours");
    expect((await back(first, { state: first.state, error: "unauthorized_client", iss: `https://${issuer}` }, "bob")).status).toBe(400);
    expect((await post({ ...theirs, go: "1", ...mine }, "bob")).status).toBe(400);
    await sent(theirs, {}, "bob");
    expect((await sent(theirs, {}, "bob")).to.searchParams.get("client_id")).toBe("ours");
    // An admin may.
    const root = (await waiting(connector, { ...ALICE, userId: "root", role: "admin" } as RequestIdentity)).form;
    const admin = visitor("root", { admin: true });
    await sent(root, {}, admin);
    const { to, ...asAdmin } = await sent(root, mine, admin);
    expect(to.searchParams.get("client_id")).toBe("mine");
    // One who is no admin any more by the way back is signed in, and their app is not everybody's.
    expect((await back(asAdmin, { state: asAdmin.state, code: "c1", iss: `https://${issuer}` }, "root")).status).toBe(200);
    expect((await sent((await waiting(connector)).form)).to.searchParams.get("client_id")).toBe("ours");
  });
});

// The Worker's own line: the pages take the person from what the edge asserts, never from a key.
it("tells the pages who is signed in to the dashboard, and never the owner of an API key", async () => {
  const secret = "a-secret-for-the-edge-of-32-bytes!";
  const { form, connector } = await waiting();
  const open = async (claims?: Record<string, unknown>, page?: string) => {
    const token = claims && (await new SignJWT({ org_id: "org-a", ...claims }).setProtectedHeader({ alg: "HS256" }).setIssuer("opencomputer-edge").setAudience("managedagents").setExpirationTime("2m").sign(new TextEncoder().encode(secret)));
    const request = new Request(`https://managedagents.test/v1/connect/${page ?? "sign-in"}`, { ...(page ? {} : { method: "POST", body: new URLSearchParams(form) }), headers: token ? { "x-opencomputer-agent-token": token } : {} });
    const response = await worker.fetch(request as never, { ...env, OC_MANAGED_AGENTS_SECRET: secret, OC_MANAGED_AGENTS_ONLY: "true", COMPUTER_PUBLIC_ORIGIN: ORIGIN, BLUE_CHANNEL_ENCRYPTION_KEY: deps.sealingKey } as never, createExecutionContext());
    return { status: response.status, text: await response.text() };
  };
  const alice = await open({ user_id: "alice", role: "member", user_name: "Alice", org_name: "Acme" });
  expect(alice.status).toBe(200);
  expect(alice.text).toMatch(/Alice[^]*Acme/);
  expect((await open()).status).toBe(401);
  expect((await open({ user_id: "bob", role: "member" })).status).toBe(403);
  expect((await open({ user_id: "alice", role: "member", key_id: "key_1", key_hash: "0".repeat(64) })).status).toBe(401);

  // What a service reads us by, with no key at all.
  const described = await open(undefined, `${connector}/client.json`);
  expect([described.status, JSON.parse(described.text)]).toMatchObject([200, { client_id: `${PAGES}/${connector}/client.json`, redirect_uris: [`${PAGES}/${connector}/callback`] }]);
  // A session's key meets the door first, on every one of these pages.
  for (const page of [undefined, `${connector}/client.json`]) {
    const session = await open({ user_id: "alice", principal: "computer", session_key: THREAD }, page);
    expect([session.status, session.text]).toEqual([403, expect.stringContaining("session_ended")]);
  }
});

describe("a sign-in's token", () => {
  /** A connection whose token its server refuses from now on, and the tokens' endpoints from now on. */
  async function refused(over: Record<string, unknown>, forms: Record<string, unknown>) {
    await set(host, { key: "Bearer first" });
    await describeIssuer();
    const { id } = await signedIn();
    await set(host, { key: "Bearer second" });
    await describeIssuer(over, forms);
    return id;
  }
  const elsewhere = { redirectTo: "https://elsewhere.example/token" };
  const second = token({ access_token: "second", refresh_token: "r2" });

  it("is renewed where the service gives tokens now", async () => {
    for (const answer of [{ status: 404, body: {} }, elsewhere]) {
      const id = await refused({ token_endpoint: `https://${issuer}/token2` }, { "/token": [answer], "/token2": [second, token({ access_token: "third", refresh_token: "r3" })] });
      const before = (await calls(issuer)).length;
      await listAgain(storeOf("org-a"), id);
      await set(host, { key: "Bearer third" });
      await listAgain(storeOf("org-a"), id);
      // The second time straight to the new one.
      expect((await calls(issuer)).slice(before).map((call) => call.path)).toEqual(["/token", "/token2", "/token2"]);
    }
  });

  it("ends the connection only when the service says it is over, or gives tokens nowhere", async () => {
    const final = ["invalid_grant", "invalid_client", "unauthorized_client", "bad_refresh_token"].map((error) => ({ status: 400, body: { error } }));
    for (const answer of [...final, elsewhere, { body: {} }]) {
      const id = await refused({}, { "/token": [answer] });
      await expect(listAgain(storeOf("org-a"), id)).rejects.toThrow();
      expect((await api("GET", `/connections/${id}`)).body, JSON.stringify(answer)).toMatchObject({ state: "disconnected", next: { action: "connect_again", url: null } });
    }
    for (const answer of [{ status: 503, body: {} }, { status: 403, body: {} }, { status: 404, body: {} }, { status: 400, body: { error: "a_code_of_its_own" } }]) {
      const id = await refused({}, { "/token": [answer, second] });
      await expect(listAgain(storeOf("org-a"), id)).rejects.toThrow();
      expect((await api("GET", `/connections/${id}`)).body.state, JSON.stringify(answer)).toBe("review");
      await listAgain(storeOf("org-a"), id);
    }
  });

  it("stays while its service cannot be found, and goes to no other that the server names since", async () => {
    const id = await refused({}, { "/token": [elsewhere] });
    await set(issuer, { documents: {} });
    await expect(listAgain(storeOf("org-a"), id)).rejects.toThrow();
    expect((await api("GET", `/connections/${id}`)).body.state).toBe("review");

    const other = `other-${issuer}`;
    await set(other, {
      documents: { "/.well-known/oauth-authorization-server": { ...metadata(), issuer: `https://${other}`, token_endpoint: `https://${other}/token` } },
      forms: { "/token": [second] },
    });
    await set(host, { documents: { "/.well-known/oauth-protected-resource/mcp": { resource: `https://${host}/mcp`, authorization_servers: [`https://${other}`] } } });
    await expect(listAgain(storeOf("org-a"), id)).rejects.toThrow();
    expect(await calls(other)).toEqual([]);
    expect((await api("GET", `/connections/${id}`)).body.state).toBe("review");
  });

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
    expect(listed._meta["dev.opencomputer/instructions"]).toBe(`Services connected when this conversation started: "Test Tracker". Search for a service's name to find its tools.`);
    expect(await rpc("tools/call", { name: listed.tools[0].name, arguments: {} })).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("more access") }] });
    expect((await api("GET", `/connections/${id}`)).body.state).toBe("connected");
    expect((await sent((await waiting(connector)).form)).to.searchParams.get("scope")).toBe("read write");
  });
});
