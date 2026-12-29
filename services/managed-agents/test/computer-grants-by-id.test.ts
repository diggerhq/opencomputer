import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import type { ComputerDurableObject } from "../src/actors/computer/durable-object.js";
import type { RequestIdentity } from "../src/edge/auth.js";
import { narrowestGrantedConnections } from "../src/edge/computer-grants.js";
import { routeComputerServiceConnections } from "../src/edge/computer-service-connections.js";
import type { ConnectorGrant } from "../src/edge/connectors/contract.js";
import { grantsInReach } from "../src/edge/connectors/reach.js";
import { routeConnectors } from "../src/edge/connectors/routes.js";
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
