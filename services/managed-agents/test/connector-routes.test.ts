// Design 032 §8: who may do what to a connector, a connection and its grants over the API.
import { env, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AccountDurableObject } from "../src/edge/account-do.js";
import { NO_USER, type RequestIdentity } from "../src/edge/auth.js";
import { submitHeaderForm } from "../src/edge/connectors/header-form.js";
import { routeConnectors } from "../src/edge/connectors/routes.js";
import type { ServiceConnections } from "../src/edge/connectors/service-grants.js";
import type { RemoteConnectorStore } from "../src/edge/connectors/store.js";

const SEALING_KEY = btoa("k".repeat(32));
const THREADS: Record<string, string> = { cs_aaaaaaaaaaaaaaaa: "alice", cs_bbbbbbbbbbbbbbbb: "bob" };
const [ALICES, BOBS] = Object.keys(THREADS) as [string, string];
const person = (userId: string, over: Partial<RequestIdentity> = {}) => ({ kind: "user", accountId: "org-a", userId, role: "member", ...over }) as RequestIdentity;
const ALICE = person("alice");
const BOB = person("bob");
const ADMIN = person("root", { role: "admin" });
const SESSION = person("computer", { principal: "computer", sessionKey: "T1:C1:1.1" });
const PROJECT = person("alice", { projectId: "prj_1" });
const NOBODY = person(NO_USER);
/** A session's key as the computer's own API carries it: with no `principal`. */
const AGENT = person("alice", { ocPrincipal: { org: "org-a", subject: ALICES, kind: "agent", via: "agent", scopes: [], audiences: [], session: ALICES, admin: false, credential: { id: "k", expiresAt: null } } });

const echo = { name: "echo", description: "Says it back", inputSchema: { type: "object" } };
const wipe = { name: "wipe", description: "Removes it", inputSchema: { type: "object" } };

let host = "";
let count = 0;
const set = (state: Record<string, unknown>) => fetch(`https://control.example/${host}`, { method: "POST", body: JSON.stringify(state) });
const storeOf = (accountId: string) => env.ACCOUNTS.getByName(accountId).connectors() as unknown as RemoteConnectorStore;

async function api(who: RequestIdentity, method: string, path: string, body?: unknown, retryKey?: string) {
  const request = new Request(`https://managedagents.test/v1${path}`, {
    method,
    headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...(retryKey ? { "idempotency-key": retryKey } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const response = await routeConnectors(request, who, {
    store: storeOf(who.accountId),
    origin: "https://app.example",
    sealingKey: SEALING_KEY,
    disconnect: (id) => env.ACCOUNTS.getByName(who.accountId).disconnectConnection(id) as Promise<unknown>,
    threadAudience: async (id) => (THREADS[id] ? { sessionKey: id, sessionId: id, ownerId: THREADS[id]! } : null),
    threadNames: async (id) => [id],
    grantorNames: async (id) => [id],
    services: env.ACCOUNTS.getByName(who.accountId) as unknown as ServiceConnections,
  });
  if (!response) throw new Error(`${method} ${path} is not a connector's`);
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}
const refusal = async (...asked: Parameters<typeof api>) => {
  const { status, body } = await api(...asked);
  return [status, body.error?.code];
};

const add = async (over: Record<string, unknown> = {}) =>
  (await api(ALICE, "POST", "/connectors", { name: "Test Tracker", url: `https://${host}/mcp`, ...over })).body.id as string;

/** A connection of Alice's, with these of its tools approved. */
async function connected(approve = ["echo", "wipe"]) {
  const connector = await add();
  const { id } = (await api(ALICE, "POST", "/connections", { connector })).body as { id: string };
  const { revision, tools } = (await api(ALICE, "GET", `/connections/${id}/tools`)).body as { revision: number; tools: Array<{ name: string; digest: string }> };
  const digests = tools.filter((tool) => approve.includes(tool.name)).map((tool) => tool.digest);
  expect((await api(ALICE, "POST", `/connections/${id}/tools/approve`, { revision, digests })).status).toBe(200);
  return { connector, id, path: `/connections/${id}`, revision, tools, digests };
}

beforeEach(async () => {
  count += 1;
  host = `routes${count}.example`;
  for (const name of ["org-a", "org-b"]) {
    await runInDurableObject(env.ACCOUNTS.getByName(name), (_: AccountDurableObject, state: DurableObjectState) => {
      for (const table of ["connector_grants", "connector_tools", "connector_connections", "connectors"]) state.storage.sql.exec(`DELETE FROM ${table}`);
    });
  }
  await set({ tools: [echo, wipe] });
});

describe("a connector", () => {
  it("is one per address, whoever adds it and however they write it", async () => {
    const url = `https://${host}/mcp`;
    const first = await api(ALICE, "POST", "/connectors", { name: "Test Tracker", url });
    expect(first.status).toBe(201);
    await set({ tools: [echo], down: true }); // One already here is not asked again.
    for (const same of [url, `${url}/`, `HTTPS://${host.toUpperCase()}:443/mcp`, `https://${host}/%6dcp`, `https://${host}/%6Dcp`]) {
      expect(await api(BOB, "POST", "/connectors", { name: "Mine", url: same }), same).toEqual({ status: 200, body: first.body });
    }
    await set({ tools: [echo], down: false });
    const ids = new Set([first.body.id]);
    for (const other of [`${url}?team=2`, `https://${host}/MCP`, `https://${host}/a/b`, `https://${host}/a%2fb`]) {
      const { status, body } = await api(BOB, "POST", "/connectors", { name: "Mine", url: other });
      expect([status, ids.has(body.id)], other).toEqual([201, false]);
      ids.add(body.id);
    }
    expect((await api(BOB, "POST", "/connectors", { name: "Mine", url: `https://${host}/a%2Fb` })).status).toBe(200);
    const atOnce = await Promise.all([ALICE, BOB].map((who) => api(who, "POST", "/connectors", { name: "Both", url: `${url}/both` })));
    expect(atOnce.map((answer) => answer.status).sort()).toEqual([200, 201]);
    expect(atOnce[0]!.body.id).toBe(atOnce[1]!.body.id);
  });

  it("answers a retried request the same, whether it made the connector or found it", async () => {
    const url = `https://${host}/mcp`;
    const id = await add();
    const found = { name: "Mine", url };
    const ask = (key: string, body: object) => api(BOB, "POST", "/connectors", body, `${host}-${key}`);
    expect(await ask("found", found)).toMatchObject({ status: 200, body: { id } });
    expect(await ask("found", { name: "Mine", url: `${url}/other` })).toMatchObject({ status: 409, body: { error: { code: "idempotency_conflict" } } });
    expect(await ask("found", found)).toMatchObject({ status: 200, body: { id } });
    const made = await ask("made", { name: "Mine", url: `${url}/made` });
    expect(made.status).toBe(201);
    expect(await ask("made", { name: "Mine", url: `${url}/made` })).toEqual(made);
  });
});

describe("a connection", () => {
  const every = (path: string): Array<[string, string, unknown?]> => [
    ["GET", path], ["GET", `${path}/tools`], ["GET", `${path}/grants`], ["POST", `${path}/tools/approve`, { revision: 1, digests: ["x"] }],
    ["POST", `${path}/tools/unapprove`, { digests: ["x"] }],
    ["PUT", `${path}/grants/user/me`], ["DELETE", `${path}/grants/user/me`], ["DELETE", path],
  ];

  it("is not found by another member, nor from another organization", async () => {
    const { connector, path } = await connected();
    for (const [method, at, body] of every(path)) {
      expect(await refusal(BOB, method, at, body), `${method} ${at}`).toEqual([404, "not_found"]);
      if (method === "DELETE" && at === path) continue; // Left to the built-in services' route, which has none either.
      expect(await refusal(person("alice", { accountId: "org-b", role: "admin" }), method, at, body), `${method} ${at}`).toEqual([404, "not_found"]);
    }
    expect((await api(BOB, "GET", `/connections?connector=${connector}`)).body.connections).toEqual([]);
    expect((await api(ALICE, "GET", path)).body.state).toBe("connected");
  });

  it("is not a machine's, a project's or an unnamed key's to use; which connectors there are, is", async () => {
    const { connector, path } = await connected();
    for (const who of [SESSION, PROJECT, NOBODY, AGENT]) {
      const asked = [
        ...every(path), ["GET", `/connections?connector=${connector}`], ["POST", "/connections", { connector }],
        ["POST", "/connectors", { name: "X", url: `https://${host}/mcp` }], ["PATCH", `/connectors/${connector}`, { name: "X" }], ["DELETE", `/connectors/${connector}`],
      ] as Array<[string, string, unknown?]>;
      for (const [method, at, body] of asked) expect(await refusal(who, method, at, body), `${who.userId} ${method} ${at}`).toEqual([403, "forbidden"]);
    }
    // Nor do they learn which connections there are.
    for (const who of [SESSION, PROJECT, NOBODY]) expect(await refusal(who, "GET", `/connections/con_${"0".repeat(32)}`)).toEqual([403, "forbidden"]);
    for (const who of [SESSION, NOBODY]) expect((await api(who, "GET", "/connectors")).body.connectors).toMatchObject([{ id: connector, addedBy: "alice", url: `https://${host}/mcp` }]);
  });

  it("can be ended by an admin, and nothing more", async () => {
    const { path, revision, digests } = await connected();
    await api(ALICE, "PUT", `${path}/grants/user/me`);
    expect(await refusal(ADMIN, "POST", `${path}/tools/approve`, { revision, digests })).toEqual([403, "forbidden"]);
    expect(await refusal(ADMIN, "POST", `${path}/tools/unapprove`, { digests })).toEqual([403, "forbidden"]);
    for (const to of ["user/me", "everyone/all", `session/${ALICES}`]) expect(await refusal(ADMIN, "PUT", `${path}/grants/${to}`)).toEqual([403, "forbidden"]);
    expect((await api(ADMIN, "DELETE", `${path}/grants/user/alice`)).status).toBe(200);
    expect((await api(ADMIN, "DELETE", path)).body.state).toBe("disconnected");
  });
});

describe("a grant", () => {
  it("goes to its owner and their own threads, and to everyone only by an admin", async () => {
    const { path } = await connected();
    for (const to of ["user/me", "user/alice", `session/${ALICES}`]) expect((await api(ALICE, "PUT", `${path}/grants/${to}`)).status, to).toBe(200);
    for (const to of ["user/bob", "everyone/all"]) expect(await refusal(ALICE, "PUT", `${path}/grants/${to}`), to).toEqual([403, "forbidden"]);
    for (const to of [`session/${BOBS}`, "session/cs_cccccccccccccccc", "bot/bot_1"]) expect(await refusal(ALICE, "PUT", `${path}/grants/${to}`), to).toEqual([404, "not_found"]);
  });

  it("to everyone holds what was reviewed, and only that", async () => {
    const { path, tools } = await connected(["echo"]);
    const alice = person("alice", { role: "admin" });
    const [read, held] = ["echo", "wipe"].map((name) => ({ name, digest: tools.find((tool) => tool.name === name)!.digest }));
    expect(await refusal(alice, "PUT", `${path}/grants/everyone/all`, { tools: [held] })).toEqual([409, "tool_not_approved"]);
    expect((await api(alice, "PUT", `${path}/grants/everyone/all`)).body).toMatchObject({ scope: "everyone", subject: "all", tools: [read] });
  });

  it("is listed in pages", async () => {
    const { path } = await connected();
    await api(ALICE, "PUT", `${path}/grants/user/me`);
    await api(ALICE, "PUT", `${path}/grants/session/${ALICES}`);
    const first = (await api(ALICE, "GET", `${path}/grants?limit=1`)).body;
    expect(first.grants).toMatchObject([{ scope: "user", subject: "alice" }]);
    const rest = (await api(ALICE, "GET", `${path}/grants?limit=1&cursor=${first.nextCursor}`)).body;
    expect(rest).toMatchObject({ grants: [{ scope: "session", subject: ALICES }], nextCursor: null });
  });
});

describe("a tool", () => {
  it("is approved as it was read: a changed one waits, and an old reading approves nothing", async () => {
    const { path, revision, digests } = await connected();
    await set({ tools: [{ ...echo, description: "Says it to others" }, wipe] });
    await runInDurableObject(env.ACCOUNTS.getByName("org-a"), (_: AccountDurableObject, state: DurableObjectState) => {
      state.storage.sql.exec("UPDATE connector_connections SET listed_at = 1");
    });
    const { tools } = (await api(ALICE, "GET", `${path}/tools`)).body;
    expect(tools.find((tool: { name: string }) => tool.name === "echo")).toMatchObject({ state: "held", previous: { definition: echo } });
    expect((await api(ALICE, "GET", path)).body.next).toMatchObject({ action: "review_tools" });
    expect(await refusal(ALICE, "POST", `${path}/tools/approve`, { revision, digests })).toEqual([409, "revision_moved"]);
  });

  it("not listed by a server that is gone is a problem of its connection, until it lists again", async () => {
    const { path, id } = await connected();
    const read = async () => { const { state, next, problem } = (await api(ALICE, "GET", path)).body; return { state, next, problem }; };
    const relist = async () => {
      await runInDurableObject(env.ACCOUNTS.getByName("org-a"), (_: AccountDurableObject, state: DurableObjectState) => void state.storage.sql.exec("UPDATE connector_connections SET listed_at = 1"));
      return (await api(ALICE, "GET", `${path}/tools`)).body.tools.length;
    };
    const well = { state: "connected", next: null, problem: null };
    expect(await read()).toEqual(well);
    await set({ tools: [echo, wipe], down: true });
    expect(await relist()).toBe(2); // As they were last read.
    const { problem, ...rest } = await read();
    expect(rest).toEqual({ state: "connected", next: null });
    expect(problem.message).toMatch(/^The server .*\.$/);
    expect(Math.abs(Date.parse(problem.since) - Date.now())).toBeLessThan(30_000);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await relist();
    expect((await read()).problem).toEqual(problem); // Since the first time.
    await set({ tools: [echo, wipe], down: false });
    await relist();
    expect(await read()).toEqual(well);
    // One that was asked before the list that is in says nothing about now.
    await storeOf("org-a").listingFailed(id, "The server could not be reached.", Date.now() - 60_000);
    expect(await read()).toEqual(well);
    await set({ tools: [echo, wipe], down: true });
    await relist();
    await api(ALICE, "DELETE", path);
    await storeOf("org-a").listingFailed(id, "The server could not be reached.", Date.now());
    expect(await read()).toEqual({ state: "disconnected", next: null, problem: null });
  });

  it("is counted, and refused its change by either digest", async () => {
    const { path, tools: [first] } = await connected(["echo"]);
    const counted = async () => { const { tools, next } = (await api(ALICE, "GET", path)).body; return [tools, next?.action ?? null]; };
    expect(await counted()).toEqual([{ total: 2, approved: 1, held: 1, changed: 0 }, null]);
    for (const which of ["now", "approved"]) {
      await set({ tools: [{ ...echo, description: `Changed, ${which}` }, wipe] });
      await runInDurableObject(env.ACCOUNTS.getByName("org-a"), (_: AccountDurableObject, state: DurableObjectState) => void state.storage.sql.exec("UPDATE connector_connections SET listed_at = 1"));
      const { revision, tools } = (await api(ALICE, "GET", `${path}/tools`)).body;
      const changed = tools.find((tool: { name: string }) => tool.name === "echo");
      expect(await counted()).toEqual([{ total: 2, approved: 0, held: 2, changed: 1 }, "review_tools"]);
      const answer = await api(ALICE, "POST", `${path}/tools/unapprove`, { digests: [which === "now" ? changed.digest : changed.previous.digest] });
      expect(answer.body.tools.find((tool: { name: string }) => tool.name === "echo"), which).toMatchObject({ state: "held", previous: null });
      expect(await counted()).toEqual([{ total: 2, approved: 0, held: 2, changed: 0 }, "review_tools"]);
      // Asked again, as after an answer that was lost, it answers the same.
      expect(await api(ALICE, "POST", `${path}/tools/unapprove`, { digests: [which === "now" ? changed.digest : changed.previous.digest] }), which).toEqual(answer);
      expect((await api(ALICE, "POST", `${path}/tools/approve`, { revision, digests: [changed.digest] })).status).toBe(200);
    }
    expect(await refusal(ALICE, "POST", `${path}/tools/unapprove`, { digests: [first!.digest, "sha256:none"] })).toEqual([400, "invalid_request"]);
    // What it was approved as before is not what is approved now, and one unknown digest takes back nothing.
    expect(await refusal(ALICE, "POST", `${path}/tools/unapprove`, { digests: [first!.digest] })).toEqual([400, "invalid_request"]);
    const now = (await api(ALICE, "GET", `${path}/tools`)).body.tools[0];
    expect(await refusal(ALICE, "POST", `${path}/tools/unapprove`, { digests: [now.digest, "sha256:none"] })).toEqual([400, "invalid_request"]);
    expect((await counted())[0]).toMatchObject({ approved: 1 });
  });

  it("taken back leaves the grants to others too, until it is granted again", async () => {
    const { path, revision, digests } = await connected();
    const alice = person("alice", { role: "admin" });
    const pinned = async () => (await api(alice, "GET", `${path}/grants`)).body.grants[0].tools.map((tool: { name: string }) => tool.name);
    await api(alice, "PUT", `${path}/grants/everyone/all`);
    expect(await pinned()).toEqual(["echo", "wipe"]);
    await api(alice, "POST", `${path}/tools/unapprove`, { digests: [digests[1]] });
    expect(await pinned()).toEqual(["echo"]);
    await api(alice, "POST", `${path}/tools/approve`, { revision, digests });
    expect(await pinned()).toEqual(["echo"]);
    await api(alice, "PUT", `${path}/grants/everyone/all`);
    expect(await pinned()).toEqual(["echo", "wipe"]);
    await api(alice, "POST", `${path}/tools/unapprove`, { digests });
    expect(await refusal(alice, "PUT", `${path}/grants/everyone/all`)).toEqual([409, "no_approved_tools"]);
    expect((await api(alice, "PUT", `${path}/grants/user/me`)).status).toBe(200); // Their own follows what they approve next.
    await api(alice, "DELETE", path);
    for (const [at, body] of [["approve", { revision, digests }], ["unapprove", { digests }]] as const) {
      expect(await refusal(alice, "POST", `${path}/tools/${at}`, body), at).toEqual([409, "connection_disconnected"]);
    }
  });
});

describe("a connector", () => {
  it("is renamed and deleted by who added it or an admin, and by no other member", async () => {
    const path = `/connectors/${await add()}`;
    expect(await refusal(BOB, "PATCH", path, { name: "Bob's" })).toEqual([403, "forbidden"]);
    expect(await refusal(BOB, "DELETE", path)).toEqual([403, "forbidden"]);
    expect((await api(BOB, "GET", path)).body.name).toBe("Test Tracker");
    expect((await api(ALICE, "PATCH", path, { name: "Tracker" })).body.name).toBe("Tracker");
    expect((await api(ADMIN, "PATCH", path, { name: "Our tracker" })).body.name).toBe("Our tracker");
    expect((await api(ALICE, "DELETE", path)).status).toBe(204);
  });

  it("does not take the name of a known service it is not", async () => {
    for (const name of ["Linear", " git hub ", "ＧＭＡＩＬ"]) {
      expect((await api(ALICE, "POST", "/connectors", { name, url: `https://${host}/mcp` })).body.error, name).toMatchObject({ code: "invalid_request", field: "name" });
    }
    expect(await refusal(ALICE, "PATCH", `/connectors/${await add()}`, { name: "Slack" })).toEqual([400, "invalid_request"]);
  });

  it("is read no further than its metadata may be long", async () => {
    const metadata = (length: number) => JSON.stringify({ pad: "x".repeat(length), authorization_servers: ["https://issuer.example"] });
    await set({ key: "Bearer right", metadata: metadata(10) });
    expect(await refusal(ALICE, "POST", "/connectors", { name: "Signs in", url: `https://${host}/mcp` })).toEqual([422, "server_not_supported"]);
    await set({ metadata: metadata(600 * 1024) });
    expect((await api(ALICE, "POST", "/connectors", { name: "Too long", url: `https://${host}/mcp` })).body.auth).toBe("header");
  });
});

describe("the page for a key", () => {
  const opened: string[] = [];
  const submit = async (fields: Record<string, string>, userId: string | null = "alice") => {
    const request = new Request("https://managedagents.test/v1/connect/header", { method: "POST", body: new URLSearchParams(fields) });
    return (await submitHeaderForm(request, {
      visitor: userId === null ? null : { userId, admin: false, accountId: "org-a" }, origin: "https://app.example", sealingKey: SEALING_KEY, storeOf: (accountId) => (opened.push(accountId), storeOf(accountId)),
    })).status;
  };

  it("opens by its own link only, reaches no organization by another, and is spent with the key", async () => {
    await set({ key: "Bearer right" });
    const { id, next } = (await api(ALICE, "POST", "/connections", { connector: await add() })).body;
    const link = Object.fromEntries(new URLSearchParams(new URL(next.url).hash.slice(1))) as { org: string; link: string };
    expect((await api(ADMIN, "GET", `/connections/${id}`)).body.next).toEqual({ action: "enter_header", url: null, expiresAt: null });

    const flipped = (link.link.at(-5) === "A" ? "B" : "A");
    for (const made of [{ ...link, org: "org-b" }, { ...link, link: link.link.slice(0, -5) + flipped + link.link.slice(-4) }, { org: "org-a", link: "" }, { org: "", link: link.link }]) {
      expect(await submit(made)).toBe(400);
    }
    expect(opened).toEqual([]);

    expect(await submit(link)).toBe(200);
    expect(await submit({ ...link, name: "Authorization", value: "wrong" })).toBe(422);
    expect(await submit({ ...link, name: "Authorization", value: "right" })).toBe(200);
    expect(await submit(link)).toBe(404);
    expect((await api(ALICE, "GET", `/connections/${id}`)).body.next).toMatchObject({ action: "review_tools" });
  });

  it("takes a key from who started the connection only", async () => {
    await set({ key: "Bearer right" });
    const { id, next } = (await api(ALICE, "POST", "/connections", { connector: await add() })).body;
    const link = Object.fromEntries(new URLSearchParams(new URL(next.url).hash.slice(1)));
    for (const fields of [link, { ...link, name: "Authorization", value: "right" }]) {
      expect(await submit(fields, "bob")).toBe(403);
      expect(await submit(fields, null)).toBe(401);
    }
    expect((await api(ALICE, "GET", `/connections/${id}`)).body.state).toBe("pending");
  });

  it("opens no more once its link has expired", async () => {
    await set({ key: "Bearer right" });
    const { next } = (await api(ALICE, "POST", "/connections", { connector: await add() })).body;
    const link = Object.fromEntries(new URLSearchParams(new URL(next.url).hash.slice(1)));
    const at = (time: number) => vi.spyOn(Date, "now").mockReturnValue(time);
    try {
      at(Date.parse(next.expiresAt) - 1);
      expect(await submit(link)).toBe(200);
      at(Date.parse(next.expiresAt));
      expect(await submit(link)).toBe(404);
      expect(await submit({ ...link, name: "Authorization", value: "right" })).toBe(404);
    } finally {
      vi.restoreAllMocks();
    }
  });
});
