import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import type { AccountDurableObject } from "../src/edge/account-do.js";
import type { ComputerDurableObject } from "../src/actors/computer/durable-object.js";
import type { RequestIdentity } from "../src/edge/auth.js";
import { attachmentsInReach, narrowestGrantedConnections } from "../src/edge/computer-grants.js";
import { grantorNames, routeComputerServiceConnections, threadNames } from "../src/edge/computer-service-connections.js";
import type { ConnectorGrant } from "../src/edge/connectors/contract.js";
import { grantsInReach } from "../src/edge/connectors/reach.js";
import { routeConnectors } from "../src/edge/connectors/routes.js";
import type { ServiceConnections } from "../src/edge/connectors/service-grants.js";
import type { ComputerServiceAttachment } from "../src/protocol.js";
import { apiSessionOf } from "./fixtures/api-session.js";
import { linkSlack } from "./fixtures/computer-link.js";

/**
 * A thread's grant is found by the thread's runner key or its `cs_` id (design 029 4.2), before anything stores one by
 * id: against the real Computer, which knows both names, and the real Account, which keeps the grants.
 */

const ID = "cs_7f3a9k2m4q8r1t6a";
const RUN = "cs_8h3j6n2w7x4y9z5b";
const THIRD = "cs_2b4d6f8h1j3k5m7n";
const keyOf = (org: string, ts: string) => `T${org}:C1:${ts}`;

async function start(stub: DurableObjectStub<ComputerDurableObject>, org: string, id: string, threadTs: string) {
  const now = new Date().toISOString();
  const settings = { model: null, effort: null, mode: "auto", speed: null };
  await stub.start({
    session: {
      id, title: "A thread", status: "idle", archived: false, owner: { id: `slack:T${org}:U1`, name: "Ada", email: null },
      origin: { type: "slack", client: null, slack: { teamId: `T${org}`, channelId: "C1", channelName: null, threadTs, url: "https://slack.test/t" } },
      settings, metadata: {}, machine: org, role: null, createdAt: now, lastActiveAt: now,
    },
    settings, role: null, bot: null,
  } as never);
}

async function computer(org: string) {
  const stub = (env as unknown as { COMPUTERS: DurableObjectNamespace<ComputerDurableObject> }).COMPUTERS.getByName(org);
  await linkSlack(stub, org, { teamId: `T${org}`, teamName: "Grants", botUserId: "UBOT", botToken: "xoxb-grants" });
  for (const [id, threadTs] of [[ID, "1.2"], [RUN, "3.4"]] as const) await start(stub, org, id, threadTs);
  // Live, as a host would report them, and the second started by the first's schedule.
  await runInDurableObject(stub, (_instance, state) => {
    state.storage.sql.exec("UPDATE sessions SET status = 'idle'");
    state.storage.sql.exec("UPDATE sessions SET scheduled_by = ? WHERE session_id = ?", ID, RUN);
  });
  return stub;
}

async function grants(org: string) {
  const account = env.ACCOUNTS.getByName(org);
  await account.upsertManagedToolConnection({ id: `lin-${org}`, provider: "linear", label: "default", ownerUserId: "dana", externalAccountId: `ca_${org}`, scopes: ["read"] });
  const grant = (subject: string) => account.grantComputerServiceConnection({ connectionId: `lin-${org}`, scope: "session", subject, grantedBy: "U1" });
  const left = async () => (await account.listComputerServiceAttachments("linear")).map((g: ComputerServiceAttachment) => g.subject).sort();
  return { account, grant, left };
}

function revoke(org: string, subject: string, bindings: unknown = env) {
  const identity: RequestIdentity = { kind: "user", userId: "dana", accountId: org };
  const request = new Request("https://managedagents.test/v1/computer/service-connections", {
    method: "DELETE",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ connectionId: `lin-${org}`, scope: "session", subject }),
  });
  return routeComputerServiceConnections(request, bindings as typeof env, identity) as Promise<Response>;
}

describe("a thread's grants by its key or its id", () => {
  it("reach the thread, and the runs its schedule starts, whichever name they are stored under", async () => {
    const org = "grants-reach";
    const stub = await computer(org);
    const { account, grant } = await grants(org);
    expect(await stub.grantAudience(keyOf(org, "3.4"))).toMatchObject({
      sessionKey: keyOf(org, "3.4"), sessionId: RUN, scheduleKey: keyOf(org, "1.2"), scheduleId: ID,
    });
    for (const subject of [keyOf(org, "1.2"), ID]) {
      await grant(subject);
      const stored = await account.listComputerServiceAttachments("linear");
      for (const asked of [keyOf(org, "1.2"), ID, keyOf(org, "3.4"), RUN]) {
        expect(narrowestGrantedConnections(stored, (await stub.grantAudience(asked))!), `${subject} for ${asked}`).toHaveLength(1);
      }
      await account.revokeComputerServiceConnection({ connectionId: `lin-${org}` });
    }
    // The run's own grant is not its schedule's.
    await grant(RUN);
    expect(narrowestGrantedConnections(await account.listComputerServiceAttachments("linear"), (await stub.grantAudience(ID))!)).toEqual([]);
  });

  it("for everyone reach a live thread whose owner is not known, and no thread that has ended", async () => {
    const org = "grants-no-owner";
    const stub = await computer(org);
    const { account } = await grants(org);
    await account.grantComputerServiceConnection({ connectionId: `lin-${org}`, scope: "everyone", subject: "", grantedBy: "U1" });
    const stored = await account.listComputerServiceAttachments("linear");
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec("UPDATE sessions SET runner_key = 'app:x', owner_id = NULL, owner_user_id = NULL WHERE session_id = ?", ID);
      state.storage.sql.exec("UPDATE sessions SET status = 'ended' WHERE session_id = ?", RUN);
    });
    const audience = await stub.grantAudience(ID);
    expect(audience).toMatchObject({ sessionId: ID });
    expect(audience!.ownerId).toBeUndefined();
    expect(narrowestGrantedConnections(stored, audience)).toHaveLength(1);
    expect(await stub.grantAudience(RUN)).toBeNull();
  });

  it("do not reach a thread whose id is another thread's runner key: the grant is that one's", async () => {
    const org = "grants-shared-name";
    const stub = await computer(org);
    const { account, grant } = await grants(org);
    // No writer makes this; a table from before ids were required might hold it.
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec("UPDATE sessions SET runner_key = ?, scheduled_by = NULL WHERE session_id = ?", ID, RUN);
    });
    await grant(ID);
    const stored = await account.listComputerServiceAttachments("linear");
    const audience = (await stub.grantAudience(keyOf(org, "1.2")))!;
    expect(audience).toMatchObject({ sessionKey: keyOf(org, "1.2") });
    expect(audience.sessionId).toBeUndefined();
    expect(narrowestGrantedConnections(stored, audience)).toEqual([]);
    // Nor through a schedule on it.
    await start(stub, org, THIRD, "5.6");
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec("UPDATE sessions SET status = 'idle', scheduled_by = ? WHERE session_id = ?", ID, THIRD);
    });
    const run = (await stub.grantAudience(keyOf(org, "5.6")))!;
    expect(run).toMatchObject({ sessionKey: keyOf(org, "5.6"), sessionId: THIRD, scheduleKey: keyOf(org, "1.2") });
    expect(run.scheduleId).toBeUndefined();
    expect(narrowestGrantedConnections(stored, run)).toEqual([]);
  });

  it("are revoked by either name, both at once, and no other thread's", async () => {
    const org = "grants-revoke";
    await computer(org);
    const { grant, left } = await grants(org);
    for (const named of [keyOf(org, "1.2"), ID]) {
      for (const subject of [keyOf(org, "1.2"), ID, RUN]) await grant(subject);
      expect((await revoke(org, named)).status).toBe(204);
      expect(await left()).toEqual([RUN]);
    }
    expect((await revoke(org, ID)).status).toBe(404);
  });

  it("are still revoked by the name given when the Computer cannot answer", async () => {
    const org = "grants-down";
    const { grant, left } = await grants(org);
    await grant(ID);
    const down = { ...env, COMPUTERS: { getByName: () => ({ grantSubjects: async () => { throw new Error("down"); } }) } };
    expect((await revoke(org, ID, down)).status).toBe(204);
    expect(await left()).toEqual([]);
  });
});

describe("a person who only ever used an API key", () => {
  it("reaches from their own sessions what they grant to themselves, or to one of those", async () => {
    const org = "grants-api-only";
    const userId = "6f0c2a4e-1111-4222-8333-444455556666"; // No WorkOS id: only its hash names a session's owner.
    const stub = (env as unknown as { COMPUTERS: DurableObjectNamespace<ComputerDurableObject> }).COMPUTERS.getByName(org);
    const now = new Date().toISOString();
    const mine = await apiSessionOf(org, userId);
    const another = await apiSessionOf(org, "another-api-user");
    // Live, as a host would report them.
    await runInDurableObject(stub, (_instance, state) => void state.storage.sql.exec("UPDATE sessions SET status = 'idle'"));

    const id = `con_${"a".repeat(32)}`;
    const reach = async (thread: string, given: ConnectorGrant) => {
      const audience = await stub.grantAudience(thread);
      return audience ? [...grantsInReach([given], audience).keys()] : [];
    };
    const view = { connection: { id, ownerUserId: userId }, connector: {} };
    const given: ConnectorGrant[] = [];
    const store = {
      view: async () => view,
      grant: async (input: { connectionId: string; scope: ConnectorGrant["scope"]; subject: string; grantedBy: string }) => {
        const grant = { ...input, ownerUserId: userId, createdAt: now } as unknown as ConnectorGrant;
        given.push(grant);
        return { grant };
      },
    };
    const put = (at: string) =>
      routeConnectors(new Request(`https://managedagents.test/v1/connections/${id}/grants/${at}`, { method: "PUT" }), { kind: "user", accountId: org, userId }, {
        store: store as never, origin: "https://app.example", sealingKey: undefined, disconnect: async () => null,
        threadAudience: (thread) => stub.grantAudience(thread) as never,
        threadNames: async (thread) => [thread],
        grantorNames: (user) => grantorNames(env, org, user),
        services: env.ACCOUNTS.getByName(org) as unknown as ServiceConnections,
      });
    // Both are known, so what keeps them apart is who they are, not that one is nobody.
    for (const [thread, owner] of [[mine, userId], [another, "another-api-user"]] as const) {
      const { ownerId, ownerIds } = (await stub.grantAudience(thread))!;
      expect([ownerId, ...(ownerIds ?? [])]).toContain(owner);
    }
    expect((await put(`session/${mine}`))!.status).toBe(200);
    expect((await put(`session/${another}`))!.status).toBe(404);
    expect((await put("user/me"))!.status).toBe(200);
    expect(given.map((grant) => grant.scope)).toEqual(["session", "user"]);
    for (const grant of given) {
      expect(await reach(mine, grant), grant.scope).toEqual([id]);
      expect(await reach(another, grant), grant.scope).toEqual([]);
    }
  });
});

describe("a built-in service's account, granted over the API", () => {
  const DANA = "user_01J9Z8Y7X6W5V4T3S2R1Q0P9N8";

  /** Dana's Linear account, and a session of theirs; linked to the Slack user U1 or to none. */
  async function granting(org: string, slack: string | null) {
    const stub = await computer(org);
    await runInDurableObject(stub, (instance) => {
      const { access } = instance as unknown as { access: { agents: { view: unknown; linkOfSlack: unknown } } };
      access.agents.view = (user: string) => (user === DANA && slack ? { linkedSlackUser: { id: slack } } : {});
      access.agents.linkOfSlack = (user: string) => (user === slack ? DANA : undefined);
    });
    const account = env.ACCOUNTS.getByName(org);
    const id = crypto.randomUUID(); // As the routes that connect an account make them.
    await account.upsertManagedToolConnection({ id, provider: "linear", label: "default", ownerUserId: DANA, externalAccountId: `ca_${org}`, scopes: ["read"] });
    const named: string[] = [];
    const down = { names: false };
    const api = async (method: string, at = "", who: Partial<RequestIdentity> = {}, { part = "/grants", sent }: { part?: string; sent?: unknown } = {}) => {
      const request = new Request(`https://managedagents.test/v1/connections/${id}${part}${at}`, { method, ...(sent ? { body: JSON.stringify(sent) } : {}) });
      const response = await routeConnectors(request, { kind: "user", accountId: org, userId: DANA, role: "member", ...who } as RequestIdentity, {
        store: account.connectors() as never, origin: "https://app.example", sealingKey: undefined, disconnect: async () => null,
        threadAudience: (thread) => stub.grantAudience(thread) as never,
        threadNames: (thread) => (named.push(thread), threadNames(env, org, thread)),
        grantorNames: (user) => (down.names ? Promise.reject(new Error("down")) : grantorNames(env, org, user)),
        services: account as unknown as ServiceConnections,
      });
      const body = (response ? await response.json() : {}) as { grants?: Array<{ scope: string; subject: string }>; stillReachedBy?: unknown[]; nextCursor?: string | null; error?: { code: string } };
      return { status: response?.status ?? null, body };
    };
    const stored = async () => (await account.listComputerServiceAttachments("linear")).map((g: ComputerServiceAttachment) => `${g.scope}:${g.subject}`).sort();
    const listed = async () => (await api("GET")).body.grants!.map((g) => `${g.scope}:${g.subject}`).sort();
    return { stub, account, id, api, stored, listed, named, down };
  }

  it("is stored under the names a thread's own grant has, once, and shown by user id and session id", async () => {
    const org = "grants-built-in";
    const { stub, account, id, api, stored, listed } = await granting(org, "U1");
    // Made before Dana linked Slack.
    await account.grantComputerServiceConnection({ connectionId: id, scope: "user", subject: DANA, grantedBy: DANA });
    expect((await api("PUT", "/user/me")).body).toMatchObject({ scope: "user", subject: DANA, tools: null });
    expect((await api("PUT", `/session/${ID}`)).body).toMatchObject({ scope: "session", subject: ID });
    expect(await stored()).toEqual([`session:${keyOf(org, "1.2")}`, "user:U1"]);
    expect(await listed()).toEqual([`session:${ID}`, `user:${DANA}`]);
    const all = await account.listComputerServiceAttachments("linear");
    expect(narrowestGrantedConnections(all, (await stub.grantAudience(ID))!)).toHaveLength(1);

    expect((await api("DELETE", `/session/${ID}`)).body.stillReachedBy).toMatchObject([{ scope: "user", subject: DANA }]);
    expect((await api("DELETE", "/user/me")).body.stillReachedBy).toEqual([]);
    expect(await stored()).toEqual([]);
    expect((await api("DELETE", "/user/me")).status).toBe(404);
  });

  it("is listed in pages, each naming only its own threads, and no other account's", async () => {
    const org = "grants-built-in-pages";
    const { account, id, api, named } = await granting(org, "U1");
    await account.upsertManagedToolConnection({ id: `con_${"c".repeat(32)}`, provider: "linear", label: "other", ownerUserId: DANA, externalAccountId: "ca_other", scopes: ["read"] });
    await account.grantComputerServiceConnection({ connectionId: `con_${"c".repeat(32)}`, scope: "session", subject: keyOf(org, "1.2"), grantedBy: DANA });
    for (const ts of ["1.2", "3.4", "9.9"]) await account.grantComputerServiceConnection({ connectionId: id, scope: "session", subject: keyOf(org, ts), grantedBy: DANA });
    const seen: string[] = [];
    for (let cursor: string | null | undefined, asked = 0; cursor !== null; asked += 1) {
      named.length = 0;
      const { body } = await api("GET", `?limit=1${cursor ? `&cursor=${cursor}` : ""}`);
      expect([body.grants!.length, named.length], `page ${asked}`).toEqual([1, 1]);
      seen.push(body.grants![0]!.subject);
      cursor = body.nextCursor!;
    }
    expect(seen.sort()).toEqual([ID, RUN, keyOf(org, "9.9")].sort());
  });

  it("to a thread the Computer no longer knows is removed as it is listed", async () => {
    const org = "grants-built-in-gone";
    const { account, id, api, stored } = await granting(org, "U1");
    const gone = keyOf(org, "9.9");
    const give = () => account.grantComputerServiceConnection({ connectionId: id, scope: "session", subject: gone, grantedBy: DANA });
    for (const at of [gone, encodeURIComponent(gone)]) {
      await give();
      expect((await api("GET")).body.grants).toMatchObject([{ scope: "session", subject: gone }]);
      expect((await api("PUT", `/session/${at}`)).body.error?.code).toBe("invalid_request");
      expect((await api("DELETE", `/session/${at}`)).status, at).toBe(200);
      expect(await stored()).toEqual([]);
    }
    expect((await api("DELETE", "/session/%zz")).body.error?.code).toBe("invalid_request");
  });

  it("reaches a published bot by the bot's own grants alone", () => {
    const given = [["bot", "bot_1"], ["bot", "bot_2"], ["session", "k"], ["user", "U1"], ["everyone", ""]].map(([scope, subject]) => ({ scope, subject }) as ComputerServiceAttachment);
    expect(attachmentsInReach(given, { bot: "bot_1", sessionKey: "k", ownerId: "U1" })).toEqual([given[0]]);
  });

  it("removed from a session answers with what still reaches that session, not another's", async () => {
    const org = "grants-built-in-left";
    const { api } = await granting(org, "U1");
    for (const thread of [ID, RUN]) expect((await api("PUT", `/session/${thread}`)).status).toBe(200);
    // RUN was started by ID's schedule, so ID's grant reaches it; RUN's own does not reach ID.
    expect((await api("DELETE", `/session/${ID}`)).body.stillReachedBy).toEqual([]);
    await api("PUT", `/session/${ID}`);
    expect((await api("DELETE", `/session/${RUN}`)).body.stillReachedBy).toMatchObject([{ scope: "session", subject: ID }]);
  });

  it("removed answers with no more than a page of what is left", async () => {
    const org = "grants-built-in-many";
    const { account, id, api, named } = await granting(org, "U1");
    await runInDurableObject(account, async (instance) => {
      for (let i = 0; i < 51; i += 1) await (instance as AccountDurableObject).grantComputerServiceConnection({ connectionId: id, scope: "session", subject: keyOf(org, `7.${i}`), grantedBy: DANA });
    });
    await api("PUT", "/user/me");
    named.length = 0;
    expect((await api("DELETE", "/user/me")).body.stillReachedBy).toHaveLength(50);
    expect(named).toHaveLength(50);
  });

  it("is not a model connection's, answers its grants alone, and takes no list of tools", async () => {
    const { account, id, api } = await granting("grants-built-in-kind", "U1");
    await runInDurableObject(account, (_instance, state) => {
      state.storage.sql.exec("UPDATE connections SET kind = 'model' WHERE id = ?", id);
    });
    expect((await api("GET")).status).toBe(404);
    await runInDurableObject(account, (_instance, state) => void state.storage.sql.exec("UPDATE connections SET kind = 'tool' WHERE id = ?", id));
    for (const part of ["", "/tools"]) expect((await api("GET", "", {}, { part })).status, part).toBeNull(); // Left to the built-in services' own routes.
    const refused = await api("PUT", "/everyone/all", { role: "admin" }, { sent: { tools: [{ name: "x", digest: "y" }] } });
    expect([refused.status, refused.body.error?.code]).toEqual([400, "invalid_request"]);
    expect((await api("GET")).body.grants).toEqual([]);
  });

  it("is listed while the Computer cannot be asked for names, and granted to nobody", async () => {
    const { api, down } = await granting("grants-built-in-down", "U1");
    for (const at of ["/user/me", `/session/${ID}`]) await api("PUT", at);
    down.names = true;
    expect((await api("GET")).body.grants).toMatchObject([{ scope: "user", subject: "U1" }, { scope: "session", subject: ID }]);
    await expect(api("PUT", "/user/me")).rejects.toThrow("down");
  });

  it("fails as a failure, not as an account that is not connected", async () => {
    const { account, api } = await granting("grants-built-in-broken", "U1");
    await runInDurableObject(account, (_instance, state) => {
      state.storage.sql.exec("CREATE TRIGGER broken BEFORE INSERT ON computer_service_attachments BEGIN SELECT RAISE(ABORT, 'storage broke'); END");
    });
    await expect(api("PUT", "/user/me")).rejects.toThrow("storage broke");
  });

  it("is stored under the user id for who has no linked Slack user", async () => {
    const { api, stored } = await granting("grants-built-in-unlinked", null);
    expect((await api("PUT", "/user/me")).status).toBe(200);
    expect(await stored()).toEqual([`user:${DANA}`]);
    expect((await api("PUT", `/session/${ID}`)).status).toBe(404); // Slack's U1 is not known to be Dana.
  });

  it("is its owner's to grant, an admin's to see and end, and nobody else's", async () => {
    const { account, id, api, listed } = await granting("grants-built-in-who", "U1");
    expect((await api("PUT", "/everyone/all")).status).toBe(403);
    expect((await api("PUT", "/everyone/all", { role: "admin" })).body).toMatchObject({ scope: "everyone", subject: "all" });
    for (const [method, at] of [["GET", ""], ["PUT", "/user/me"], ["DELETE", "/everyone/all"]] as const) {
      expect((await api(method, at, { userId: "user_other" })).status, method).toBe(404);
    }
    const admin = { userId: "user_admin", role: "admin" } as const;
    expect((await api("PUT", "/user/me", admin)).status).toBe(403);
    expect((await api("GET", "", admin)).body.grants).toHaveLength(1);
    expect((await api("DELETE", "/everyone/all", admin)).status).toBe(200);
    expect(await listed()).toEqual([]);
    await account.disconnectConnection(id);
    expect((await api("PUT", "/user/me")).body.error?.code).toBe("connection_not_connected");
  });
});
