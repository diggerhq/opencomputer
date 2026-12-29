// Design 032 §7: the catalogue, services connected through Composio. What is here is what would hand
// somebody's account to another, or show a service twice, if it broke.
import { env, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";

import type { AccountDurableObject } from "../src/edge/account-do.js";
import type { RequestIdentity } from "../src/edge/auth.js";
import { finishCatalogueSignIn, submitCatalogueSignIn } from "../src/edge/connectors/catalogue-sign-in.js";
import { CATALOGUE } from "../src/edge/connectors/catalogue.js";
import type { Visitor } from "../src/edge/connectors/connect-page.js";
import { routeConnectors } from "../src/edge/connectors/routes.js";
import type { ServiceConnections } from "../src/edge/connectors/service-grants.js";
import type { RemoteConnectorStore } from "../src/edge/connectors/store.js";
import { COMPOSIO_KEY } from "./fixtures/mcp-fakes.mjs";

const ORIGIN = "https://app.example";
const PAGES = `${ORIGIN}/api/managed-agents/connect`;
const ALICE = { kind: "user", accountId: "org-a", userId: "alice", role: "member" } as RequestIdentity;
const storeOf = (accountId: string) => env.ACCOUNTS.getByName(accountId).connectors() as unknown as RemoteConnectorStore;
const visitor = (userId: string): Visitor => ({ userId, admin: false, accountId: "org-a" });
const deps = { sealingKey: btoa("k".repeat(32)), origin: ORIGIN, storeOf, catalogueKey: COMPOSIO_KEY };
const visiting = (who: string) => ({ ...deps, visitor: visitor(who) });

const set = (at: string, state: Record<string, unknown>) => fetch(`https://control.example/${at}`, { method: "POST", body: JSON.stringify(state) });
const calls = async (at: string) => (await (await fetch(`https://control.example/${at}`)).json()) as Array<{ method?: string; path?: string; body?: any; headers: Record<string, string>; message?: { method: string } }>;

async function api(method: string, path: string, body?: unknown, { who = ALICE, catalogue = true } = {}) {
  const response = await routeConnectors(
    new Request(`https://managedagents.test/v1${path}`, { method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) }),
    who,
    {
      store: storeOf("org-a"), origin: ORIGIN, sealingKey: deps.sealingKey,
      disconnect: (id) => env.ACCOUNTS.getByName("org-a").disconnectConnection(id) as Promise<unknown>,
      threadAudience: async () => null,
      threadNames: async (id) => [id],
      grantorNames: async (id) => [id],
      services: env.ACCOUNTS.getByName("org-a") as unknown as ServiceConnections,
      catalogue,
    },
  );
  return { status: response!.status, body: response!.status === 204 ? null : ((await response!.json()) as any) };
}

const account = (id: string, over: Record<string, unknown> = {}) => ({
  id, status: "ACTIVE", user_id: "", toolkit: { slug: "notion" }, auth_config: { id: "ac_VLAumRmtdqRf" }, data: { email: "alice@example.com" }, ...over,
});

/** A Notion connection of Alice's, sent on to sign in: its id, the state, and the cookie the browser keeps. */
async function sent() {
  const connector = (await api("POST", "/connectors", { catalogue: "notion" })).body.id as string;
  const { id, next } = (await api("POST", "/connections", { connector })).body;
  expect(next.action).toBe("sign_in");
  const link = new URL(next.url);
  expect(link.origin + link.pathname).toBe(`${PAGES}/catalogue`);
  const form = Object.fromEntries(new URLSearchParams(link.hash.slice(1)));
  const post = (more: Record<string, string>, who = "alice") =>
    submitCatalogueSignIn(new Request(`${PAGES}/catalogue`, { method: "POST", body: new URLSearchParams({ ...form, ...more }) }), visiting(who));
  const consent = await post({});
  expect([consent.status, consent.headers.get("refresh")]).toEqual([200, null]);
  expect(await consent.text()).toContain("Notion");
  const onward = await post({ go: "1" });
  expect(onward.status, await onward.clone().text()).toBe(200);
  expect(onward.headers.get("refresh")).toMatch(/^0;url=https:\/\/connect\.composio\.example\//);
  const link_ = (await calls("composio")).findLast((call) => call.path === "/api/v3/connected_accounts/link")!;
  const callback = new URL(link_.body.callback_url);
  return { connector, id: id as string, user: link_.body.user_id as string, link: link_.body, callback, cookie: onward.headers.get("set-cookie")!.split(";")[0]! };
}
const back = ({ callback, cookie, connector }: { callback: URL; cookie: string; connector: string }, answer: Record<string, string>, who = "alice") => {
  const address = new URL(callback);
  for (const [key, value] of Object.entries(answer)) address.searchParams.set(key, value);
  return finishCatalogueSignIn(new Request(address, { headers: { cookie } }), connector, visiting(who));
};

beforeEach(async () => {
  await runInDurableObject(env.ACCOUNTS.getByName("org-a"), (_: AccountDurableObject, state: DurableObjectState) => {
    for (const table of ["connector_grants", "connector_tools", "connector_connections", "connectors", "connector_sign_ins"]) state.storage.sql.exec(`DELETE FROM ${table}`);
  });
  await set("composio", { accounts: {}, calls: [] });
  await set("composio-mcp.example", { tools: [{ name: "NOTION_SEARCH", description: "Searches Notion", inputSchema: { type: "object" } }], calls: [] });
});

describe("the catalogue", () => {
  it("is a fixed list without the services OpenComputer connects itself", async () => {
    const ids = CATALOGUE.map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const own of ["gmail", "googlecalendar", "googledrive", "googlesheets", "linear", "github", "googlesuper"]) expect(ids).not.toContain(own);
    const { status, body } = await api("GET", "/connectors/catalogue");
    expect(status).toBe(200);
    expect(body.services).toContainEqual({ id: "notion", name: "Notion", connector: null });
    expect(JSON.stringify(body)).not.toMatch(/composio|ac_/i);
  });

  it("is empty where there is no key to serve it with, and adds nothing", async () => {
    expect((await api("GET", "/connectors/catalogue", undefined, { catalogue: false })).body).toEqual({ services: [] });
    expect((await api("POST", "/connectors", { catalogue: "notion" }, { catalogue: false })).status).toBe(503);
  });

  it("adds a service once, by its id alone, named by the service", async () => {
    const first = await api("POST", "/connectors", { catalogue: "notion" });
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({ name: "Notion", auth: "catalogue", catalogue: "notion" });
    const again = await api("POST", "/connectors", { catalogue: "notion" });
    expect([again.status, again.body.id]).toEqual([200, first.body.id]);
    expect((await api("GET", "/connectors/catalogue")).body.services).toContainEqual({ id: "notion", name: "Notion", connector: first.body.id });
    expect((await api("POST", "/connectors", { catalogue: "notion", name: "Mine" })).status).toBe(400);
    expect((await api("POST", "/connectors", { catalogue: "gmail" })).status).toBe(400);
    expect((await api("POST", "/connectors", { name: "Notion 2", url: first.body.url })).status).toBe(400);
  });
});

describe("a catalogue sign-in", () => {
  it("pins the connection to the account it made, and reads its tools with the project's key", async () => {
    const way = await sent();
    expect(way.user).toBe(`oc-connector:${way.id}`);
    expect(way.link.auth_config_id).toBe("ac_VLAumRmtdqRf");
    await set("composio", { accounts: { ca_1: account("ca_1", { user_id: way.user }) } });
    const response = await back(way, { status: "success", connected_account_id: "ca_1" });
    expect(response.status, await response.clone().text()).toBe(200);

    const session = (await calls("composio")).find((call) => call.path === "/api/v3.1/tool_router/session")!;
    expect(session.body).toMatchObject({
      user_id: way.user, toolkits: { enable: ["notion"] }, connected_accounts: { notion: ["ca_1"] },
      manage_connections: { enable: false }, search: { enable: false }, workbench: { enable: false },
    });
    const { body } = await api("GET", `/connections/${way.id}`);
    expect(body).toMatchObject({ state: "review", account: { id: "ca_1", name: "alice@example.com" }, next: { action: "review_tools" } });
    const served = await calls("composio-mcp.example");
    expect(served.map((call) => call.message?.method)).toContain("tools/list");
    expect(served.every((call) => call.headers["x-api-key"] === COMPOSIO_KEY)).toBe(true);
    expect(JSON.stringify(body)).not.toContain("composio-mcp.example");
  });

  it("takes no account another user, another service or an unfinished sign-in has", async () => {
    for (const [name, over] of [
      ["other user", { user_id: "oc-connector:con_someone" }],
      ["other config", { auth_config: { id: "ac_other" } }],
      ["not active", { status: "INITIATED" }],
    ] as const) {
      const way = await sent();
      await set("composio", { accounts: { ca_x: account("ca_x", { ...{ user_id: way.user }, ...over }) } });
      const response = await back(way, { status: "success", connected_account_id: "ca_x" });
      expect(response.status, name).toBe(400);
      expect((await api("GET", `/connections/${way.id}`)).body.next.action, name).toBe("sign_in");
    }
  });

  it("is finished by who started it only, once, and not when Composio says it failed", async () => {
    const way = await sent();
    await set("composio", { accounts: { ca_1: account("ca_1", { user_id: way.user }) } });
    expect((await back(way, { status: "success", connected_account_id: "ca_1" }, "bob")).status).toBe(403);
    expect((await back(way, { status: "success", connected_account_id: "ca_1" })).status).toBe(404);

    const failed = await sent();
    expect((await back(failed, { status: "failed" })).status).toBe(400);
  });

  it("lets go of the account at Composio when the connection ends", async () => {
    const way = await sent();
    await set("composio", { accounts: { ca_1: account("ca_1", { user_id: way.user }) } });
    expect((await back(way, { status: "success", connected_account_id: "ca_1" })).status).toBe(200);
    expect((await api("DELETE", `/connections/${way.id}`)).status).toBeLessThan(300);
    await expect.poll(async () => (await calls("composio")).some((call) => call.method === "DELETE" && call.path === "/api/v3/connected_accounts/ca_1")).toBe(true);
  });
});
