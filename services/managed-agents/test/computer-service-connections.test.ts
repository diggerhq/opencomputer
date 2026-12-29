// Work 080 step 1: grants of account-owned connections to the organization's computer.
import { createExecutionContext, env, runInDurableObject, SELF, waitOnExecutionContext } from "cloudflare:test";
import { SignJWT } from "jose";
import { describe, expect, it, vi } from "vitest";
import type { AccountDurableObject } from "../src/edge/account-do.js";
import type { ComputerServiceAttachment } from "../src/protocol.js";
import type { Subject } from "../src/auth/subject.js";
import { NO_USER, type RequestIdentity } from "../src/edge/auth.js";
import worker from "../src/edge/index.js";
import { routeComputerServiceConnections } from "../src/edge/computer-service-connections.js";

const PATH = "https://managedagents.test/v1/computer/service-connections";

function account() {
  return env.ACCOUNTS.getByName("local");
}

/** Inside the object, so a thrown error is the method's, not an RPC rejection. */
function inAccount(fn: (instance: AccountDurableObject) => void) {
  return runInDurableObject(account(), (instance: AccountDurableObject) => fn(instance));
}

async function linear(id: string, ownerUserId: string, label = "default") {
  await account().upsertManagedToolConnection({
    id,
    provider: "linear",
    label,
    ownerUserId,
    externalAccountId: `ca_${id}`,
    scopes: ["read", "issues:create"],
  });
}

function person(userId: string, role?: string): RequestIdentity {
  return { kind: "user", userId, accountId: "local", ...(role ? { role } : {}) };
}

function call(identity: RequestIdentity, method: string, body?: unknown) {
  const request = new Request(PATH, {
    method,
    ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
  });
  return routeComputerServiceConnections(request, env, identity) as Promise<Response>;
}

describe("computer service attachments", () => {
  it("keeps one grant per service, label and audience, and lists them all", async () => {
    await linear("grant-a", "alice");
    await linear("grant-b", "bob");
    const a = account();
    await a.grantComputerServiceConnection({ connectionId: "grant-a", scope: "everyone", subject: "ignored", grantedBy: "alice" });
    await a.grantComputerServiceConnection({ connectionId: "grant-a", scope: "user", subject: "U_ALICE", grantedBy: "U_ALICE" });
    await a.grantComputerServiceConnection({ connectionId: "grant-a", scope: "session", subject: "T1:C1:1.1", grantedBy: "U_ALICE" });
    // The same audience again: Bob's connection replaces Alice's behind the thread's grant.
    await a.grantComputerServiceConnection({ connectionId: "grant-b", scope: "session", subject: "T1:C1:1.1", grantedBy: "U_BOB" });
    const listed = await a.listComputerServiceAttachments("linear");
    expect(listed.map((g: ComputerServiceAttachment) => [g.scope, g.subject, g.connectionId, g.grantedBy])).toEqual([
      ["everyone", "", "grant-a", "alice"],
      ["session", "T1:C1:1.1", "grant-b", "U_BOB"],
      ["user", "U_ALICE", "grant-a", "U_ALICE"],
    ]);
    await inAccount((instance) =>
      expect(() =>
        instance.grantComputerServiceConnection({ connectionId: "grant-a", scope: "user", subject: "", grantedBy: "alice" }),
      ).toThrow(/subject/),
    );

    expect(await a.revokeComputerServiceConnection({ connectionId: "grant-a", scope: "user" })).toBe(1);
    expect(await a.revokeComputerServiceConnection({ connectionId: "grant-a" })).toBe(1);
    expect((await a.listComputerServiceAttachments()).map((g: ComputerServiceAttachment) => g.connectionId)).toEqual(["grant-b"]);

    // Deleting the connection takes its grants with it.
    await a.removeConnection("grant-b");
    expect(await a.listComputerServiceAttachments()).toEqual([]);
  });

  it("grants only connected managed OAuth connections", async () => {
    await account().upsertManagedToolConnection({
      id: "grant-pending",
      provider: "linear",
      label: "default",
      ownerUserId: "alice",
      scopes: ["read"],
      status: "pending",
    });
    await inAccount((instance) =>
      expect(() =>
        instance.grantComputerServiceConnection({ connectionId: "grant-pending", scope: "everyone", subject: "", grantedBy: "alice" }),
      ).toThrow(/connected tool connection/),
    );
  });

  it("from Slack lists only the owner's grantable connections and grants only those, never to everyone", async () => {
    await linear("slack-mine", "carol", "work");
    await linear("slack-theirs", "dave");
    const a = account();
    expect(await a.grantableComputerConnections("carol", "linear")).toEqual([{ id: "slack-mine", label: "work" }]);
    expect(await a.grantableComputerConnections("carol", "gmail")).toEqual([]);
    await a.grantOwnComputerServiceConnection({ connectionId: "slack-mine", ownerUserId: "carol", scope: "session", subject: "T1:C9:9.9", grantedBy: "U_CAROL" });
    expect((await a.listComputerServiceAttachments("linear")).find((g: ComputerServiceAttachment) => g.subject === "T1:C9:9.9")?.connectionId).toBe("slack-mine");
    await inAccount((instance) => {
      expect(() =>
        instance.grantOwnComputerServiceConnection({ connectionId: "slack-theirs", ownerUserId: "carol", scope: "user", subject: "U_CAROL", grantedBy: "U_CAROL" }),
      ).toThrow(/not found/);
      expect(() =>
        instance.grantOwnComputerServiceConnection({ connectionId: "slack-mine", ownerUserId: "carol", scope: "everyone" as "user", subject: "", grantedBy: "U_CAROL" }),
      ).toThrow(/dashboard/);
    });
    await a.revokeComputerServiceConnection({ connectionId: "slack-mine" });
  });

  it("moves a Slack user's connections to the dashboard user they linked, and their grants keep resolving", async () => {
    await linear("moved-gina", "slack:U_GINA", "work");
    await linear("kept-hal", "slack:U_HAL");
    const a = account();
    await a.grantOwnComputerServiceConnection({ connectionId: "moved-gina", ownerUserId: "slack:U_GINA", scope: "user", subject: "U_GINA", grantedBy: "U_GINA" });
    expect(await a.moveSlackConnections("slack:U_GINA", "gina")).toBe(1);
    expect((await a.listConnections("gina")).map((c: { id: string }) => c.id)).toEqual(["moved-gina"]);
    expect(await a.listConnections("slack:U_GINA")).toEqual([]);
    const grant = (await a.listComputerServiceAttachments("linear")).find((g: ComputerServiceAttachment) => g.connectionId === "moved-gina");
    expect([grant?.scope, grant?.subject, grant?.connection.ownerUserId]).toEqual(["user", "U_GINA", "gina"]);
    expect((await a.ownComputerConnections(["slack:U_GINA", "gina"])).map((c: { connectionId: string }) => c.connectionId)).toEqual(["moved-gina"]);
    // Another Slack user's stay; a dashboard user's never move, nor to a Slack user.
    expect((await a.listConnections("slack:U_HAL")).map((c: { id: string }) => c.id)).toEqual(["kept-hal"]);
    await inAccount((instance) => {
      expect(() => instance.moveSlackConnections("gina", "hal")).toThrow(/Slack user's/);
      expect(() => instance.moveSlackConnections("slack:U_HAL", "slack:U_GINA")).toThrow(/Slack user's/);
    });
    await a.revokeComputerServiceConnection({ connectionId: "moved-gina" });
  });

  it("from Slack lists the owners' connections with their grants, and revokes only for an owner", async () => {
    await linear("own-erin", "erin", "work");
    await linear("own-frank", "frank");
    const a = account();
    await a.grantOwnComputerServiceConnection({ connectionId: "own-erin", ownerUserId: "erin", scope: "session", subject: "T1:C1:1.1", grantedBy: "U_ERIN" });
    await a.grantOwnComputerServiceConnection({ connectionId: "own-frank", ownerUserId: "frank", scope: "user", subject: "U_FRANK", grantedBy: "U_FRANK" });
    expect(await a.ownComputerConnections(["erin"])).toEqual([
      { connectionId: "own-erin", service: "linear", label: "work", ownerUserId: "erin", grants: [{ scope: "session", subject: "T1:C1:1.1" }] },
    ]);
    // Someone else's grant: nothing revoked, whatever the button says.
    expect(await a.revokeOwnComputerServiceConnection({ connectionId: "own-frank", ownerUserIds: ["erin"], scope: "user", subject: "U_FRANK" })).toBe(0);
    expect(await a.revokeOwnComputerServiceConnection({ connectionId: "own-erin", ownerUserIds: ["slack:U_ERIN", "erin"], scope: "session", subject: "T1:C1:1.1" })).toBe(1);
    expect((await a.ownComputerConnections(["erin"]))[0]?.grants).toEqual([]);
    expect((await a.listComputerServiceAttachments("linear")).some((g: ComputerServiceAttachment) => g.connectionId === "own-frank")).toBe(true);
    await a.revokeComputerServiceConnection({ connectionId: "own-frank" });
  });

  it("lets only an admin grant their own connection to everyone, and its owner or an admin revoke", async () => {
    await linear("route-alice", "alice");
    await linear("route-bob", "bob", "bob");

    expect((await call(person("alice"), "POST", { connectionId: "route-alice" })).status).toBe(403);
    // Another person's connection is not found, even for an admin.
    expect((await call(person("alice", "admin"), "POST", { connectionId: "route-bob" })).status).toBe(404);
    const granted = await call(person("alice", "admin"), "POST", { connectionId: "route-alice" });
    expect(granted.status).toBe(201);
    const body = (await granted.json()) as Record<string, unknown> & { connection: object };
    expect(body).toMatchObject({ service: "linear", scope: "everyone", subject: "", grantedBy: "alice" });
    expect(body.connection).not.toHaveProperty("ownerUserId");
    expect(body.connection).not.toHaveProperty("externalAccountId");

    // Thread and personal grants come from Slack; the dashboard lists and revokes them too.
    await account().grantComputerServiceConnection({ connectionId: "route-bob", scope: "user", subject: "U_BOB", grantedBy: "U_BOB" });
    const listed = async (who: RequestIdentity) =>
      ((await (await call(who, "GET")).json()) as { attachments: Array<{ connectionId: string }> }).attachments.map((g) => g.connectionId).sort();
    expect(await listed(person("carol", "admin"))).toEqual(["route-alice", "route-bob"]);
    // Bob's own is his to see; to Carol, who is no admin, only what is for everyone.
    expect(await listed(person("bob"))).toEqual(["route-alice", "route-bob"]);
    expect(await listed(person("carol"))).toEqual(["route-alice"]);

    expect((await call(person("carol"), "DELETE", { connectionId: "route-bob", scope: "user", subject: "U_BOB" })).status).toBe(404);
    expect((await call(person("carol"), "DELETE", { connectionId: "route-alice", scope: "nobody" })).status).toBe(400);
    expect((await call(person("bob"), "DELETE", { connectionId: "route-bob", scope: "user", subject: "U_BOB" })).status).toBe(204);
    expect((await call(person("carol", "admin"), "DELETE", { connectionId: "route-alice", scope: "everyone" })).status).toBe(204);
    expect((await call(person("carol", "admin"), "DELETE", { connectionId: "route-alice", scope: "everyone" })).status).toBe(404);
  });

  it("revokes only the grant it names, never all of a connection's grants", async () => {
    await linear("revoke-one", "dana");
    const a = account();
    await a.grantComputerServiceConnection({ connectionId: "revoke-one", scope: "everyone", subject: "", grantedBy: "dana" });
    await a.grantComputerServiceConnection({ connectionId: "revoke-one", scope: "user", subject: "U_DANA", grantedBy: "U_DANA" });
    await a.grantComputerServiceConnection({ connectionId: "revoke-one", scope: "session", subject: "T1:C5:5.1", grantedBy: "U_DANA" });
    await a.grantComputerServiceConnection({ connectionId: "revoke-one", scope: "session", subject: "T1:C5:5.2", grantedBy: "U_DANA" });
    const left = async () =>
      (await a.listComputerServiceAttachments("linear"))
        .filter((g: ComputerServiceAttachment) => g.connectionId === "revoke-one")
        .map((g: ComputerServiceAttachment) => `${g.scope}:${g.subject}`);

    // No scope, or a scope without its subject, names no grant: nothing is revoked.
    expect((await call(person("dana"), "DELETE", { connectionId: "revoke-one" })).status).toBe(400);
    expect((await call(person("dana"), "DELETE", { connectionId: "revoke-one", scope: "session" })).status).toBe(400);
    expect((await call(person("dana"), "DELETE", { connectionId: "revoke-one", scope: "user", subject: "" })).status).toBe(400);
    expect(await left()).toEqual(["everyone:", "session:T1:C5:5.1", "session:T1:C5:5.2", "user:U_DANA"]);

    expect((await call(person("dana"), "DELETE", { connectionId: "revoke-one", scope: "session", subject: "T1:C5:5.1" })).status).toBe(204);
    expect(await left()).toEqual(["everyone:", "session:T1:C5:5.2", "user:U_DANA"]);
    expect((await call(person("dana"), "DELETE", { connectionId: "revoke-one", scope: "user", subject: "U_DANA" })).status).toBe(204);
    expect(await left()).toEqual(["everyone:", "session:T1:C5:5.2"]);
    // `everyone` has no subject; one sent is ignored, so it cannot widen the match.
    expect((await call(person("dana"), "DELETE", { connectionId: "revoke-one", scope: "everyone", subject: "T1:C5:5.2" })).status).toBe(204);
    expect(await left()).toEqual(["session:T1:C5:5.2"]);
    expect((await call(person("dana"), "DELETE", { connectionId: "revoke-one", scope: "session", subject: "T1:C5:5.1" })).status).toBe(404);
    await a.revokeComputerServiceConnection({ connectionId: "revoke-one" });
  });

  it("lists a member the grants that are theirs by their Slack name too, and still lists when the Computer does not answer", async () => {
    await linear("seen-dana", "dana");
    await linear("seen-erin", "erin", "erin");
    const a = account();
    await a.grantComputerServiceConnection({ connectionId: "seen-dana", scope: "session", subject: "T1:C7:7.1", grantedBy: "U_DANA" });
    await a.grantComputerServiceConnection({ connectionId: "seen-erin", scope: "session", subject: "T1:C7:7.2", grantedBy: "U_ERIN" });
    // Made by Dana, and made for Dana, with an account that is not theirs.
    await a.grantComputerServiceConnection({ connectionId: "seen-erin", scope: "session", subject: "T1:C7:7.3", grantedBy: "U_DANA" });
    await a.grantComputerServiceConnection({ connectionId: "seen-erin", scope: "user", subject: "U_DANA", grantedBy: "U_ERIN" });
    const seen = async (who: RequestIdentity, names: () => Promise<string[]>) => {
      const bindings = { ACCOUNTS: env.ACCOUNTS, COMPUTERS: { getByName: () => ({ grantorNames: names }) } };
      const response = (await routeComputerServiceConnections(new Request(PATH), bindings, who))!;
      expect(response.status).toBe(200);
      return ((await response.json()) as { attachments: ComputerServiceAttachment[] }).attachments
        .filter((g) => g.connectionId.startsWith("seen-")).map((g) => g.subject).sort();
    };
    expect(await seen(person("dana"), async () => ["U_DANA", "dana"])).toEqual(["T1:C7:7.1", "T1:C7:7.3", "U_DANA"]);
    expect(await seen(person("frank"), async () => ["frank"])).toEqual([]);
    const down = async () => { throw new Error("down"); };
    expect(await seen(person("dana"), down)).toEqual(["T1:C7:7.1"]);
    expect(await seen(person("frank", "admin"), down)).toHaveLength(4);
    for (const connectionId of ["seen-dana", "seen-erin"]) await a.revokeComputerServiceConnection({ connectionId });
  });

  it("refuses the computer, project keys and other routes", async () => {
    await linear("route-computer", "alice");
    const computer: RequestIdentity = { ...person("computer", "admin"), principal: "computer", sessionKey: "T1:C1:1.1" };
    expect((await call(computer, "GET")).status).toBe(403);
    expect((await call(computer, "POST", { connectionId: "route-computer" })).status).toBe(403);
    expect((await call({ ...person("alice", "admin"), projectId: "p1" }, "GET")).status).toBe(403);
    // All keys that record no creator would be one person.
    expect((await call(person(NO_USER), "GET")).status).toBe(403);
    // Through the computer API, who asks arrives only as `ocPrincipal`: the computer's key is refused,
    // and a member's admin comes from it.
    const via = (kind: "agent" | "member", admin: boolean, userId: string): RequestIdentity => ({
      ...person(userId),
      ocPrincipal: { org: "local", subject: userId, kind, via: "api", scopes: [], audiences: [], admin, credential: { id: "k", expiresAt: null } },
    });
    expect((await call(via("agent", true, "computer"), "GET")).status).toBe(403);
    expect((await call(via("agent", true, "computer"), "POST", { connectionId: "route-computer" })).status).toBe(403);
    expect((await call(via("member", false, "alice"), "POST", { connectionId: "route-computer" })).status).toBe(403);
    const byAdmin = await call(via("member", true, "alice"), "POST", { connectionId: "route-computer" });
    expect(byAdmin.status).toBe(201);
    expect((await call(via("member", true, "alice"), "DELETE", { connectionId: "route-computer", scope: "everyone" })).status).toBe(204);
    const other = new Request("https://managedagents.test/v1/computer/sessions");
    expect(await routeComputerServiceConnections(other, env, person("alice"))).toBeNull();
  });

  it("is mounted on the edge", async () => {
    const listed = await SELF.fetch(PATH);
    expect(listed.status).toBe(200);
    // The local development operator is an admin; an unknown connection is not found.
    const granted = await SELF.fetch(PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ connectionId: "anything" }),
    });
    expect(granted.status).toBe(404);
  });
});

// The one line between a built-in service's answer and the use summary of the bot (design 031 3.4), lost once in a merge.
describe("a session's call to a built-in service", () => {
  it("is told to Org when the service took it, and not when it or the platform refused", async () => {
    await linear("used-linear", "alice", "used");
    await account().grantComputerServiceConnection({ connectionId: "used-linear", scope: "everyone", subject: "", grantedBy: "alice" });
    const secret = "a-secret-for-the-edge-of-32-bytes!";
    const token = await new SignJWT({ org_id: "local", principal: "computer", session_key: "T1:C7:7.7" })
      .setProtectedHeader({ alg: "HS256" }).setIssuer("opencomputer-edge").setAudience("managedagents").setExpirationTime("2m").sign(new TextEncoder().encode(secret));
    const recordUses = vi.fn(async () => undefined);
    let subject: Subject = { kind: "owner" };
    const org = { recordUses, subjectOf: async () => subject };
    const computer = { grantAudience: async (sessionKey: string) => ({ sessionKey, ownerId: "alice" }) };
    const bindings = {
      ...env, OC_MANAGED_AGENTS_SECRET: secret, COMPOSIO_API_KEY: "test", COMPOSIO_LINEAR_AUTH_CONFIG_ID: "test",
      ORGS: { getByName: () => org, idFromName: (name: string) => name, get: () => org },
      COMPUTERS: { getByName: () => computer, idFromName: (name: string) => name, get: () => computer },
    };
    let status = 401;
    const service = vi.fn(async () => Response.json({ status, data: {} }));
    vi.stubGlobal("fetch", service);
    const ask = async () => {
      const context = createExecutionContext();
      const response = await worker.fetch(new Request("https://managedagents.test/v1/connections/linear/fetch", {
        method: "POST", headers: { "content-type": "application/json", "x-opencomputer-agent-token": token },
        body: JSON.stringify({ service: "linear", label: "used", path: "/graphql", body: "{}" }),
      }), bindings as never, context);
      await waitOnExecutionContext(context);
      return { http: response.status, ...((await response.json()) as { status?: number; error?: { code?: string } }) };
    };
    try {
      expect(await ask()).toMatchObject({ http: 200, status: 401 });
      expect(recordUses).not.toHaveBeenCalled();
      status = 200;
      expect(await ask()).toMatchObject({ http: 200, status: 200 });
      expect(recordUses).toHaveBeenCalledExactlyOnceWith("T1:C7:7.7", [expect.objectContaining({ kind: "connection", id: "used-linear", operation: "call" })]);
      // The same key when its session acts as a published bot: the route is open to it, and the grant for everyone is not its.
      // Then as nobody, which the door stops.
      recordUses.mockClear();
      service.mockClear();
      subject = { kind: "bot", bot: "cs_bot1" };
      expect(await ask()).toMatchObject({ http: 404, error: { code: "connection_not_found" } });
      subject = { kind: "none" };
      expect(await ask()).toMatchObject({ http: 403, error: { code: "session_ended" } });
      expect(service).not.toHaveBeenCalled();
      expect(recordUses).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
