import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import type { ComputerDurableObject } from "../src/actors/computer/durable-object.js";
import type { RequestIdentity } from "../src/edge/auth.js";
import { narrowestGrantedConnections } from "../src/edge/computer-grants.js";
import { grantorNames, routeComputerServiceConnections, threadNames } from "../src/edge/computer-service-connections.js";
import type { ConnectorGrant } from "../src/edge/connectors/contract.js";
import { grantsInReach } from "../src/edge/connectors/reach.js";
import { routeConnectors } from "../src/edge/connectors/routes.js";
import type { ServiceConnections } from "../src/edge/connectors/service-grants.js";
import type { ComputerServiceAttachment } from "../src/protocol.js";
import { memberId } from "../src/ids/session-ids.js";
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
    settings, role: null,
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
    const settings = { model: null, effort: null, mode: "auto", speed: null };
    for (const [id, owner] of [[ID, userId], [RUN, "another-api-user"]] as const) {
      await stub.start({
        session: {
          id, title: "By key", status: "idle", archived: false, owner: { id: await memberId(owner), name: "", email: null },
          origin: { type: "api", client: null, slack: null }, settings, metadata: {}, machine: org, role: null, createdAt: now, lastActiveAt: now,
        },
        settings, role: null,
      } as never);
    }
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
    expect((await put(`session/${ID}`))!.status).toBe(200);
    expect((await put(`session/${RUN}`))!.status).toBe(404);
    expect((await put("user/me"))!.status).toBe(200);
    expect(given.map((grant) => grant.scope)).toEqual(["session", "user"]);
    for (const grant of given) {
      expect(await reach(ID, grant), grant.scope).toEqual([id]);
      expect(await reach(RUN, grant), grant.scope).toEqual([]);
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
    const id = `con_${"b".repeat(32)}`;
    await account.upsertManagedToolConnection({ id, provider: "linear", label: "default", ownerUserId: DANA, externalAccountId: `ca_${org}`, scopes: ["read"] });
    const api = async (method: string, at = "", who: Partial<RequestIdentity> = {}) => {
      const request = new Request(`https://managedagents.test/v1/connections/${id}/grants${at}`, { method });
      const response = (await routeConnectors(request, { kind: "user", accountId: org, userId: DANA, role: "member", ...who } as RequestIdentity, {
        store: account.connectors() as never, origin: "https://app.example", sealingKey: undefined, disconnect: async () => null,
        threadAudience: (thread) => stub.grantAudience(thread) as never,
        threadNames: (thread) => threadNames(env, org, thread),
        grantorNames: (user) => grantorNames(env, org, user),
        services: account as unknown as ServiceConnections,
      }))!;
      const body = await response.json() as { grants?: Array<{ scope: string; subject: string }>; stillReachedBy?: unknown[]; error?: { code: string } };
      return { status: response.status, body };
    };
    const stored = async () => (await account.listComputerServiceAttachments("linear")).map((g: ComputerServiceAttachment) => `${g.scope}:${g.subject}`).sort();
    const listed = async () => (await api("GET")).body.grants!.map((g) => `${g.scope}:${g.subject}`).sort();
    return { stub, account, id, api, stored, listed };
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
