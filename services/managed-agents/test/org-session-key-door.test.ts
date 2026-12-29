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
const SESSION_API = ["GET /computer/sessions", "POST /computer/sessions", "GET /computer/secrets", "GET /computer/me", `GET /computer/sessions/${WORK}`];

const keyed = (org: string, session: string | null) => {
  const oc_principal = { org, subject: session, kind: "agent", via: "agent", session, scopes: ["sessions:read", "sessions:write"], audiences: [], admin: false, credential: { id: `sk:${org}:${session}:9999999999`, expiresAt: 9999999999 } };
  return new SignJWT({ org_id: org, user_id: "computer", principal: "computer", ...(session ? { session_key: session, oc_principal } : {}) })
    .setProtectedHeader({ alg: "HS256" }).setIssuer("opencomputer-edge").setAudience("managedagents").setExpirationTime("1h")
    .sign(new TextEncoder().encode((env as unknown as { OC_MANAGED_AGENTS_SECRET: string }).OC_MANAGED_AGENTS_SECRET));
};

/** The refusal's reason and status, or null when the door let the request through (whatever the route then said). */
async function refused(org: string, session: string | null, route: string, api = false): Promise<string | null> {
  const [method, path] = route.split(" ") as [string, string];
  const response = await SELF.fetch(`https://managedagents.test/v1${path}`, {
    method,
    headers: { "x-opencomputer-agent-token": await keyed(org, session), "content-type": "application/json", ...(api ? { "x-opencomputer-surface": "api" } : {}) },
    ...(method === "GET" ? {} : { body: "{}" }),
  });
  const text = await response.text();
  const reason = /published_bot|session_ended|computer_key_forbidden/.exec(text)?.[0];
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
        expect(await each(SESSION_API, (r) => refused("door-list", id, r, true))).toEqual(all(SESSION_API, "403 published_bot"));
      }
      expect(await refused("door-list", WORK, `POST /computer/work/threads/${WORK}/asks`, true)).toBeNull();
      expect(await refused("door-list", WORK, `PUT /computer/work/threads/${WORK}/doc`, true)).toBe("403 published_bot");
      for (const id of [WORK, THREAD]) expect(await each(PERSON_ONLY, (r) => refused("door-list", id, r))).toEqual(all(PERSON_ONLY, "403 computer_key_forbidden"));
      expect(await refused("door-list", WORK, "GET /connections")).toBeNull();
      expect(await each([...OFF_LIST, "GET /connections"], (r) => refused("door-list", THREAD, r))).toEqual(all([...OFF_LIST, "GET /connections"], null));
      expect(await each(SESSION_API, (r) => refused("door-list", THREAD, r, true))).toEqual(all(SESSION_API, null));
    });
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

  it("matches a listed route whole, by its method and path", () => {
    const calls: [string, string][] = [["POST", "/v1/mcp"], ["GET", "/v1/connections"], ["POST", "/v1/connections/linear/fetch"]];
    for (const [method, path] of calls) expect(publishedMayCall(method, path), path).toBe(true);
    for (const [method, path] of [["GET", "/v1/mcp"], ["POST", "/v1/mcp/"], ["POST", "/v1/connections"], ["POST", "/v1/connections/a/b/fetch"], ["POST", "/v1/connections/../fetch"], ["POST", "/x/v1/mcp"]] as const) {
      expect(publishedMayCall(method, path), `${method} ${path}`).toBe(false);
    }
  });
});
