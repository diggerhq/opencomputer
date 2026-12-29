import { env, SELF } from "cloudflare:test";
import { SignJWT } from "jose";
import { describe, expect, it } from "vitest";
import { publishedMayCall } from "../src/auth/published-routes.js";
import type { Principal } from "../src/auth/principal.js";
import { admissionChanged } from "../src/actors/org/bot-state.js";
import { becomeBot } from "../src/actors/org/conversations.js";
import { readSession } from "../src/actors/org/records.js";
import { startThread } from "../src/actors/org/start-thread.js";
import { emptySummary } from "../src/actors/org/summary.js";
import { transact } from "../src/actors/org/tx.js";
import type { RequestIdentity } from "../src/edge/auth.js";
import { sessionKeyDoor } from "../src/edge/session-key-door.js";
import { MUTATION_ROUTES_ALSO, MUTATION_TABLE } from "../src/actors/org/mutations/table.js";
import { API_ROUTES } from "../src/http/api/route-table.js";
import type { Sql } from "../src/durable/sql.js";
import { member, withActor } from "./org.test.js";

/**
 * What a session's key opens (design 031 3.2), through the whole gateway. Permissions: a route let through here is one
 * an audience can use with the organization's reach, by asking a bot to.
 */

const [THREAD, BOT, WORK, UNKNOWN] = ["cs_0000000000000d01", "cs_0000000000000d02", "cs_0000000000000d03", "cs_0000000000000d04"] as const;

/** What a person's thread reaches today and a bot's must not: one of each kind of route, both surfaces. */
const OFF_LIST = [
  "GET /projects", "POST /projects", "GET /projects/p1/secrets", "POST /projects/p1/database/query", "GET /projects/p1/webhooks",
  "GET /sessions", "POST /sessions", "GET /sessions/s1/logs", "GET /connections/linear",
  "POST /computer/memory/credentials", "GET /computer/service-connections", "GET /computer",
  "GET /mcp", "DELETE /mcp", "GET /no-such-route",
  "GET /connectors", "GET /connectors/ctr_1", "GET /connections/con_1", "GET /connections/con_1/tools", "GET /connections/con_1/grants",
];
/** Refused to every session's key, a person's thread's too: only a person connects and grants. */
const PERSON_ONLY = [
  "DELETE /connections/linear", "POST /connections/linear", "POST /computer/service-connections",
  "POST /connectors", "PATCH /connectors/ctr_1", "DELETE /connectors/ctr_1", "POST /connections", "DELETE /connections/con_1",
  "POST /connections/con_1/tools/approve", "PUT /connections/con_1/grants/user/me", "DELETE /connections/con_1/grants/user/me",
];
/** The session API, whole. A route added to the table is asked for here too. Its two that connect and grant are PERSON_ONLY's, and `slackFile` is a bot's too. */
const SESSION_API = API_ROUTES.map(({ method, path }) => `${method} /computer/${path.replace(/^\//, "").replaceAll("{sessionId}", WORK).replace(/\{\w+\}/g, "x1")}`).filter((route) => !/^(POST|DELETE) .computer.service-connections$/.test(route) && !route.endsWith("/slack-file"));
/** The one of it a published bot has: the files sent to it in Slack. */
const slackFile = (id: string) => `POST /computer/sessions/${id}/slack-file`;

const signed = (claims: Record<string, unknown>) =>
  new SignJWT(claims)
    .setProtectedHeader({ alg: "HS256" }).setIssuer("opencomputer-edge").setAudience("managedagents").setExpirationTime("1h")
    .sign(new TextEncoder().encode((env as unknown as { OC_MANAGED_AGENTS_SECRET: string }).OC_MANAGED_AGENTS_SECRET));
/** `other`: the session `session_key` names, when not the principal's. */
const keyed = (org: string, session: string | null, other = session) => {
  const oc_principal = { org, subject: session, kind: "agent", via: "agent", session, scopes: ["sessions:read", "sessions:write"], audiences: [], admin: false, credential: { id: `sk:${org}:${session}:9999999999`, expiresAt: 9999999999 } };
  return signed({ org_id: org, user_id: "computer", principal: "computer", ...(session ? { session_key: other, oc_principal } : {}) });
};

/** The refusal's reason and status, or null when the door let the request through (whatever the route then said). */
async function refused(org: string, session: string | null, route: string, api = false, other = session): Promise<string | null> {
  const [method, path] = route.split(" ") as [string, string];
  const response = await SELF.fetch(`https://managedagents.test/v1${path}`, {
    method,
    headers: { "x-opencomputer-agent-token": await keyed(org, session, other), "content-type": "application/json", ...(api ? { "x-opencomputer-surface": "api" } : {}) },
    ...(method === "GET" ? {} : { body: "{}" }),
  });
  const text = await response.text();
  const reason = /published_bot|session_ended|session_mismatch|computer_key_forbidden/.exec(text)?.[0];
  return reason ? `${response.status} ${reason}` : null;
}

/** A person's thread, and a published bot with a thread beneath it, as the route that publishes will make one. */
async function seeded(org: string, then: (sql: Sql) => Promise<void>) {
  await withActor(org, async (actor, _fakes, sql) => {
    const owner = member("usr_a", org);
    await actor.createSession(owner, { id: THREAD });
    transact(sql, Date.now(), (tx) => {
      const n = { id: BOT, owner: "usr_a", origin: { type: "api" } as never, machine: org, createdBy: "user:usr_a", summary: emptySummary({}, null), audience: "member:usr_a", writers: ["user:usr_a"], bot: true, published: { audience: "org" as const, from: null } };
      becomeBot(tx, startThread(tx, n));
      tx.sql.exec("UPDATE session SET opened_at = 1 WHERE id = ?", BOT);
      admissionChanged(tx, readSession(sql, BOT)!);
    });
    const bot: Principal = { ...owner, subject: BOT, kind: "agent", via: "agent", audiences: [], session: BOT };
    expect(await actor.createSession(bot, { id: WORK, input: "Look" })).toMatchObject({ ok: true });
    await then(sql);
  });
}
const each = async (routes: string[], ask: (route: string) => Promise<string | null>) => Object.fromEntries(await Promise.all(routes.map(async (r) => [r, await ask(r)] as const)));
const all = (routes: string[], answer: string | null) => Object.fromEntries(routes.map((r) => [r, answer]));

describe("a session's key at the platform's door", () => {
  it("opens only the listed routes beneath a published bot, and every route as before for a person's thread", async () => {
    await seeded("door-list", async () => {
      for (const id of [BOT, WORK]) {
        expect(await each(OFF_LIST, (r) => refused("door-list", id, r))).toEqual(all(OFF_LIST, "403 published_bot"));
      }
      for (const id of [WORK, THREAD]) expect(await each(PERSON_ONLY, (r) => refused("door-list", id, r))).toEqual(all(PERSON_ONLY, "403 computer_key_forbidden"));
      expect(await refused("door-list", WORK, "GET /connections")).toBeNull();
      expect(await each([...OFF_LIST, "GET /connections"], (r) => refused("door-list", THREAD, r))).toEqual(all([...OFF_LIST, "GET /connections"], null));
    });
  });

  // The door leaves this read open; the route behind it is for people only, whoever's thread asks.
  it("shows a session none of the organization's grants, on either surface", async () => {
    await seeded("door-grants", async () => {
      const account = env.ACCOUNTS.getByName("door-grants");
      await account.upsertManagedToolConnection({ id: "door-linear", provider: "linear", label: "default", ownerUserId: "someone", externalAccountId: "ca_door", scopes: ["read"] });
      await account.grantComputerServiceConnection({ connectionId: "door-linear", scope: "everyone", subject: "", grantedBy: "someone" });
      for (const api of [false, true]) {
        const response = await SELF.fetch("https://managedagents.test/v1/computer/service-connections", {
          headers: { "x-opencomputer-agent-token": await keyed("door-grants", THREAD), ...(api ? { "x-opencomputer-surface": "api" } : {}) },
        });
        expect(response.status).toBe(403);
        expect(await response.text()).not.toMatch(/door-linear|attachments/);
      }
    });
  });

  // A request per route of the table, so more time than most.
  it("opens none of the session API beneath a published bot but asking its owner, and all of it as before for a person's thread", { timeout: 20_000 }, async () => {
    await seeded("door-api", async () => {
      expect(await each(SESSION_API, (r) => refused("door-api", WORK, r, true))).toEqual(all(SESSION_API, "403 published_bot"));
      // The mutations have routes of their own: of those, only asking the owner.
      expect(await refused("door-api", WORK, `POST /computer/work/threads/${WORK}/asks`, true)).toBeNull();
      expect(await refused("door-api", WORK, `PUT /computer/work/threads/${WORK}/doc`, true)).toBe("403 published_bot");
      expect(await each(SESSION_API, (r) => refused("door-api", THREAD, r, true))).toEqual(all(SESSION_API, null));
    });
  });

  it("lists, of the whole mutation table, only asking the owner, and nothing beneath it", () => {
    const at = (path: string) => `/v1/computer${path.replace(/\{\w+\}/g, WORK)}`;
    const mutations = [...MUTATION_TABLE, ...Object.values(MUTATION_ROUTES_ALSO).map(([method, path]) => ({ method, path }))];
    expect(mutations.length).toBeGreaterThan(40);
    expect(mutations.filter((m) => publishedMayCall(m.method, at(m.path))).map((m) => `${m.method} ${m.path}`)).toEqual(["POST /work/threads/{sid}/asks"]);
    const asks = at("/work/threads/{sid}/asks");
    for (const [method, path] of [["GET", asks], ["POST", `${asks}/x`], ["POST", `${asks}x`], ["POST", `/v1/x${asks}`], ["POST", at("/work/threads/{sid}/x/asks")]] as const) expect(publishedMayCall(method, path)).toBe(false);
  });

  it("opens nothing for a session that does not exist, a key that names none, or a bot that has ended, from the next call", async () => {
    await seeded("door-none", async (sql) => {
      const routes = ["GET /connections", "GET /projects", "POST /mcp"];
      for (const id of [UNKNOWN, null]) expect(await each(routes, (r) => refused("door-none", id, r))).toEqual(all(routes, "403 session_ended"));
      expect(await refused("door-none", WORK, "GET /connections")).toBeNull();
      transact(sql, Date.now(), (tx) => {
        tx.sql.exec("UPDATE session SET done_at = 1 WHERE id = ?", BOT);
      });
      expect(await each(routes, (r) => refused("door-none", WORK, r))).toEqual(all(routes, "403 session_ended"));
    });
  });

  it("opens nothing for an assertion that names two sessions, and nothing when Org cannot say", async () => {
    await seeded("door-two", async () => {
      expect(await refused("door-two", THREAD, "GET /connections", false, WORK)).toBe("403 session_mismatch");
      expect(await refused("door-two", WORK, "GET /connections", false, THREAD)).toBe("403 session_mismatch");
    });
    const identity = { kind: "user", accountId: "door-down", userId: "computer", principal: "computer", sessionKey: THREAD } as const;
    const url = new URL("https://managedagents.test/v1/projects");
    const down = { ORGS: { getByName: () => ({ subjectOf: async () => { throw new Error("Org is away"); } }) } };
    await expect(sessionKeyDoor(new Request(url), down as never, { ...identity }, url)).rejects.toThrow("Org is away");
  });

  it("asks Org about every key but one that says it is a person's thread, and times it", async () => {
    const asked: string[] = [];
    const env = { ORGS: { getByName: () => ({ subjectOf: async (id: string) => (asked.push(id), { kind: "bot", bot: BOT }) }) } };
    const url = new URL("https://managedagents.test/v1/projects");
    const door = async (more: object) => {
      const identity: RequestIdentity = { kind: "user", accountId: "o", userId: "computer", principal: "computer", sessionKey: THREAD, ...more };
      const refusal = await sessionKeyDoor(new Request(url), env as never, identity, url);
      return { status: refusal?.status ?? null, subject: identity.subject, timed: typeof identity.doorMs };
    };
    expect(await door({ sessionPerson: true })).toEqual({ status: null, subject: { kind: "owner" }, timed: "number" });
    expect(asked).toEqual([]);
    expect(await door({})).toEqual({ status: 403, subject: { kind: "bot", bot: BOT }, timed: "number" });
    expect(asked).toEqual([THREAD]);
    // The session API names the session by its agent alone.
    const agent = (session: string) => ({ principal: undefined, sessionKey: undefined, ocPrincipal: { kind: "agent", session } });
    expect(await door({ sessionPerson: true, ...agent(THREAD) })).toMatchObject({ status: null, subject: { kind: "owner" } });
    expect(asked).toEqual([THREAD]);
    expect(await door(agent(WORK))).toMatchObject({ status: 403, subject: { kind: "bot" } });
    expect(asked).toEqual([THREAD, WORK]);
    // The word opens nothing beside two sessions, or none.
    expect(await door({ sessionPerson: true, ocPrincipal: { kind: "agent", session: WORK } })).toMatchObject({ status: 403, subject: undefined });
    expect(await door({ sessionPerson: true, sessionKey: undefined })).toMatchObject({ status: 403, subject: { kind: "none" } });
    expect(asked).toEqual([THREAD, WORK]);
  });

  it("opens to a published bot's session the files sent to it, and no other session's", async () => {
    await seeded("door-file", async (sql) => {
      const ask = async (key: string, id: string) => {
        const [method, path] = slackFile(id).split(" ") as [string, string];
        const response = await SELF.fetch(`https://managedagents.test/v1${path}`, {
          method, headers: { "x-opencomputer-agent-token": await keyed("door-file", key), "x-opencomputer-surface": "api", "content-type": "application/json" }, body: JSON.stringify({ pass: "none" }),
        });
        return `${response.status} ${/pass_invalid|session_ended|published_bot|forbidden/.exec(await response.text())?.[0]}`;
      };
      // `pass_invalid` is the route's own answer: the door let it through.
      for (const id of [BOT, WORK, THREAD]) expect(await ask(id, id)).toBe("403 pass_invalid");
      expect(await ask(WORK, BOT)).toBe("403 forbidden");
      expect(await ask(WORK, THREAD)).toBe("403 forbidden");
      transact(sql, Date.now(), (tx) => {
        tx.sql.exec("UPDATE session SET opened_at = NULL WHERE id = ?", BOT);
      });
      for (const id of [BOT, WORK]) expect(await ask(id, id)).toBe("403 session_ended");
    });
  });

  it("refuses a published bot's secrets to the person who owns it, and not their own thread's", async () => {
    await seeded("door-secrets", async () => {
      const asOwner = async (id: string) => {
        const oc_principal = { ...member("usr_a", "door-secrets"), scopes: ["sessions:read", "sessions:write", "secrets:read", "secrets:write"] };
        const token = await signed({ org_id: "door-secrets", user_id: "usr_a", oc_principal });
        return Promise.all((["GET /secrets", "PUT /secrets/API", "DELETE /secrets/API"]).map(async (route) => {
          const [method, path] = route.split(" ") as [string, string];
          const response = await SELF.fetch(`https://managedagents.test/v1/computer/sessions/${id}${path}`, {
            method, headers: { "x-opencomputer-agent-token": token, "x-opencomputer-surface": "api", "content-type": "application/json" }, ...(method === "PUT" ? { body: JSON.stringify({ value: "v" }) } : {}),
          });
          return /published_bot/.test(await response.text()) ? response.status : null;
        }));
      };
      for (const id of [BOT, WORK]) expect(await asOwner(id)).toEqual([403, 403, 403]);
      expect(await asOwner(THREAD)).toEqual([null, null, null]);
    });
  });

  it("matches a listed route whole, by its method and path", () => {
    const calls: [string, string][] = [["POST", "/v1/mcp"], ["GET", "/v1/connections"], ["POST", "/v1/connections/linear/fetch"], ["POST", `/v1/computer/sessions/${WORK}/slack-file`]];
    for (const [method, path] of calls) expect(publishedMayCall(method, path), path).toBe(true);
    for (const [method, path] of [["GET", "/v1/mcp"], ["POST", "/v1/mcp/"], ["POST", "/v1/connections"], ["POST", "/v1/connections/a/b/fetch"], ["POST", "/v1/connections/../fetch"], ["POST", "/x/v1/mcp"], ["GET", `/v1/computer/sessions/${WORK}/slack-file`], ["POST", `/v1/computer/sessions/${WORK}/slack-file/x`], ["POST", `/v1/computer/sessions/${WORK}/turns`]] as const) {
      expect(publishedMayCall(method, path), `${method} ${path}`).toBe(false);
    }
  });
});
