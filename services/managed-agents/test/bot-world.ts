import { env, runInDurableObject } from "cloudflare:test";
import { expect, vi } from "vitest";
import type { BotAudience } from "../src/api-objects/bot.js";
import type { Principal } from "../src/auth/principal.js";
import type { OrgDurableObject } from "../src/actors/org/durable-object.js";
import { sqlOf, type Sql } from "../src/durable/sql.js";
import type { AccountDurableObject } from "../src/edge/account-do.js";
import type { RequestIdentity } from "../src/edge/auth.js";
import { routeComputerApi } from "../src/http/api/dispatch.js";
import { open, publish } from "./published-bot.js";

/**
 * An organization with a private and a published bot of Ana's, reached as a client reaches it: the real route, Org,
 * Computer and Account. GitHub's list of repositories and the edge's of members are given.
 */
export const bindings = env as unknown as { ORGS: DurableObjectNamespace<OrgDurableObject>; COMPUTERS: DurableObjectNamespace; ACCOUNTS: DurableObjectNamespace<AccountDurableObject> };
export const [ANA, BEN, CAT] = ["usr_a", "usr_b", "usr_c"] as [string, string, string];
export const PEOPLE: BotAudience = { people: [ANA, BEN] };
let worlds = 0;

export async function world(audience: BotAudience = PEOPLE) {
  const n = ++worlds;
  const org = `org_bots${n}`;
  const [BOT, PRIVATE] = [`cs_${n.toString(16).padStart(12, "0")}0f01`, `cs_${n.toString(16).padStart(12, "0")}0f02`];
  const person = (subject: string): Principal => ({ org, subject, kind: "key", via: "api", scopes: ["sessions:read", "sessions:write", "work:read", "work:write"], audiences: ["org", `member:${subject}`], admin: false, credential: { id: "key_1", expiresAt: null } });
  const agent = (id: string): Principal => ({ ...person(ANA), subject: id, kind: "agent", via: "agent", audiences: [], session: id });
  const call = async (as: string | Principal, method: string, path: string, body?: unknown, idem?: string): Promise<{ status: number; body: any; at: string | null }> => {
    const url = new URL(`https://blue.test/v1/computer${path}`);
    const identity = { kind: "user", userId: "user_1", accountId: org, organizationId: org, ocPrincipal: typeof as === "string" ? person(as) : as } as RequestIdentity;
    const request = new Request(url, { method, headers: { "content-type": "application/json", ...(idem ? { "idempotency-key": idem } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const res = await routeComputerApi(request, env as never, identity, org, { computerApi: vi.fn() } as never, url.pathname.slice("/v1/computer".length));
    const text = await res.text();
    const location = res.headers.get("location");
    return { status: res.status, body: text ? JSON.parse(text) : null, at: location && new URL(location, url).pathname.slice("/v1/computer".length) };
  };

  const stub = bindings.ORGS.getByName(org);
  await stub.listBots(person(ANA), {});
  // Who is a member, as the edge says; none of them has to have signed in.
  await runInDurableObject(stub, (instance) => void (instance.out = { ...instance.out, members: async (people) => people.filter((m) => [ANA, BEN, CAT, "usr_d"].includes(m)) }));
  const store = <T>(fn: (sql: Sql) => T): Promise<T> => runInDurableObject(stub, (_i, state) => fn(sqlOf(state.storage)));
  await store((sql) => {
    publish(sql, BOT, org, null, audience);
    open(sql, BOT);
  });
  await stub.createSession(person(ANA), { id: PRIVATE });
  expect((await call(ANA, "POST", "/bots", { from: PRIVATE })).status).toBe(201);

  // The organization's computer: whose dashboard user each member is, and what its GitHub App reaches.
  const reached = [{ id: 77, fullName: "acme/billing" }];
  await runInDurableObject(bindings.COMPUTERS.getByName(org), (instance, state) => {
    state.storage.sql.exec("INSERT OR REPLACE INTO settings (key, value) VALUES ('accountId', ?), ('repositories', ?)", org, JSON.stringify(reached));
    for (const m of [ANA, BEN]) state.storage.sql.exec("INSERT INTO dashboard_members (member, user_id) VALUES (?, ?)", m, `user_${m}`);
    Object.assign((instance as any).repositories, { refresh: async () => reached, relist: async () => reached });
  });
  /** A connected connector of `owner`'s, with two tools of which `approved` is. */
  const connection = (owner: string, name: string, approved: string | null = "read"): Promise<string> =>
    runInDurableObject(bindings.ACCOUNTS.getByName(org), (instance, state) => {
      const connectors = instance.connectors();
      const { connector } = connectors.createConnector({ name, url: `https://${name.toLowerCase()}.example/mcp`, auth: "none", addedBy: owner });
      const { id } = connectors.createConnection({ connectorId: connector.id, ownerUserId: `user_${owner}`, label: owner })!;
      const { sql } = state.storage;
      sql.exec("UPDATE connections SET status = 'connected' WHERE id = ?", id);
      ["read", "wipe"].forEach((tool, i) => {
        sql.exec("INSERT INTO connector_tools (connection_id, name, position, digest, definition_json, approved_digest, approved_definition_json) VALUES (?, ?, ?, ?, '{}', ?, '{}')", id, tool, i, `d_${tool}`, tool === approved ? `d_${tool}` : null);
        sql.exec("INSERT INTO connector_tool_aliases (alias, connection_id, tool, digest) VALUES (?, ?, ?, ?)", `${id}_${tool}`, id, tool, `d_${tool}`);
      });
      return id;
    });
  /** `owner`'s connection to a built-in service: `label` is the account it is to. */
  const service = (owner: string, id: string, label: string): Promise<string> =>
    runInDurableObject(bindings.ACCOUNTS.getByName(org), (instance, state) => {
      instance.connectors();
      state.storage.sql.exec("INSERT INTO connections (id, kind, provider, label, owner_user_id, agent_id, alias, scopes_json, status, created_at, updated_at) VALUES (?, 'tool', 'linear', ?, ?, '', '', '[]', 'connected', '', '')", id, label, `user_${owner}`);
      return id;
    });
  const at = `/bots/${BOT}/grants`;
  const events = async () => (await call(ANA, "GET", `/bots/${BOT}/events?types=bot.grants.changed`)).body.events.map((e: any) => [e.data.change, e.data.grant.label]);
  const admins = (list: string[]) => store((sql) => void sql.exec("UPDATE meta SET admins = ? WHERE k = 1", JSON.stringify(list)));
  return { BOT, PRIVATE, at, stub, person, agent, call, store, connection, service, events, admins };
}

export const error = (r: { status: number; body: any }) => [r.status, r.body?.error?.code, r.body?.error?.reason ?? r.body?.error?.field];
