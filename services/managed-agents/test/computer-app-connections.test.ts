import { describe, expect, it } from "vitest";
import type { ApiRequest } from "../src/actors/computer/contract.js";
import { AppConnections, type AppConnectionDeps, grantOwnerIds } from "../src/actors/computer/held-for-org/app-connections.js";
import { narrowestGrantedConnections } from "../src/edge/computer-grants.js";
import type { ComputerServiceAttachment, Connection } from "../src/protocol.js";

const caller = (subject: string): ApiRequest => ({
  principal: {
    org: "org_1",
    subject,
    kind: "member",
    via: "app",
    scopes: [],
    audiences: [],
    admin: false,
    credential: { id: "c", expiresAt: null },
  },
  name: null,
  email: null,
  client: null,
  requestId: "r",
});

const TRACKER = `cn_${"a".repeat(32)}`;

function setup(slack?: string, given: { connectionId: string; bot: string }[] = []) {
  const grants: Array<{ connectionId: string; ownerUserId: string; scope: string; subject: string }> = [];
  const told: string[] = [];
  const deps: AppConnectionDeps = {
    row: (id) =>
      id === "cs_1" ? { key: "cs_1", ownerId: null, ownerUserId: "usr_owner" } : id === "cs_slack" ? { key: "T1:C1:1.1", ownerId: "U1", ownerUserId: null } : undefined,
    userOf: (m) => ({ usr_owner: "user_owner", usr_other: "user_other" })[m] ?? null,
    slackOf: (m) => (m === "usr_owner" ? slack : undefined),
    connectorName: async (id) => (id === TRACKER ? 'Tracker"\nx' : null),
    grantable: async (owner, service) =>
      service === TRACKER ? [{ id: `con_${owner}`, label: "Tracker" }].filter(() => owner.startsWith("user_")) : service !== "gmail" ? [] : owner === "user_owner" ? [{ id: "conn_mine", label: "me@x.com" }] : owner === `slack:${slack}` ? [{ id: "conn_slack", label: "slack@x.com" }] : [],
    owned: async (owners) => given.map((g) => ({ connectionId: g.connectionId, service: "gmail", label: "x", ownerUserId: owners[0]!, grants: [{ scope: "bot" as const, subject: g.bot }] })),
    grant: async (input) => void grants.push(input),
    granted: (key, service) => void told.push(`${key}:${service}`),
  };
  return { app: new AppConnections(deps), grants, told };
}

describe("connection asks in the app (work 080)", () => {
  it("lists the owner's connections and both scopes", async () => {
    const { app } = setup("U1");
    const reply = await app.api(caller("usr_owner"), { op: "connections.session.get", sessionId: "cs_1", service: "gmail" });
    expect(reply.status).toBe(200);
    expect(reply.body).toMatchObject({ service: "gmail", scopes: ["session", "user"] });
    expect((reply.body as { connections: Array<{ id: string }> }).connections.map((c) => c.id)).toEqual(["conn_mine", "conn_slack"]);
  });

  it("grants to the thread and tells the runner", async () => {
    const { app, grants, told } = setup();
    const reply = await app.api(caller("usr_owner"), { op: "connections.session.grant", sessionId: "cs_1", service: "gmail", body: { connectionId: "conn_mine" } });
    expect(reply.status).toBe(200);
    expect(grants).toEqual([{ connectionId: "conn_mine", ownerUserId: "user_owner", scope: "session", subject: "cs_1", grantedBy: "usr_owner" }]);
    expect(told).toEqual(["cs_1:gmail"]);
  });

  it("names a user grant by the linked Slack user, else the dashboard user", async () => {
    const linked = setup("U1");
    await linked.app.api(caller("usr_owner"), { op: "connections.session.grant", sessionId: "cs_1", service: "gmail", body: { connectionId: "conn_slack", scope: "user" } });
    expect(linked.grants[0]).toMatchObject({ subject: "U1", ownerUserId: "slack:U1", scope: "user" });
    const unlinked = setup();
    await unlinked.app.api(caller("usr_owner"), { op: "connections.session.grant", sessionId: "cs_1", service: "gmail", body: { connectionId: "conn_mine", scope: "user" } });
    expect(unlinked.grants[0]).toMatchObject({ subject: "user_owner", scope: "user" });
  });

  it("lets others grant only to the thread, and only their own connections", async () => {
    const { app, grants } = setup();
    const op = { op: "connections.session.grant", sessionId: "cs_1", service: "gmail" } as const;
    expect((await app.api(caller("usr_other"), { ...op, body: { connectionId: "conn_mine", scope: "user" } })).status).toBe(403);
    expect((await app.api(caller("usr_other"), { ...op, body: { connectionId: "conn_mine" } })).status).toBe(404);
    expect(grants).toEqual([]);
  });

  it("grants a connector as its own routes do: the thread by its id, the person by their dashboard user", async () => {
    const { app, grants, told } = setup("U1");
    const reply = await app.api(caller("usr_owner"), { op: "connections.session.get", sessionId: "cs_slack", service: TRACKER });
    expect(reply.body).toEqual({ service: TRACKER, name: "Tracker' x", scopes: ["session", "user"], connections: [{ id: "con_user_owner", label: "Tracker" }] });
    for (const scope of ["session", "user"]) {
      const body = { connectionId: "con_user_owner", scope };
      expect((await app.api(caller("usr_owner"), { op: "connections.session.grant", sessionId: "cs_slack", service: TRACKER, body })).status).toBe(200);
    }
    const by = { connectionId: "con_user_owner", ownerUserId: "user_owner", grantedBy: "user_owner" };
    expect(grants).toEqual([{ ...by, scope: "session", subject: "cs_slack" }, { ...by, scope: "user", subject: "user_owner" }]);
    expect(told).toEqual([`T1:C1:1.1:${TRACKER}`, `T1:C1:1.1:${TRACKER}`]);
  });

  it("lets nobody but the thread's owner give it a connector, whose tools would not reach it", async () => {
    const { app, grants } = setup("U1");
    for (const sessionId of ["cs_1", "cs_slack"]) {
      const reply = await app.api(caller("usr_other"), { op: "connections.session.get", sessionId, service: TRACKER });
      expect(reply.body).toMatchObject({ scopes: [], connections: [] });
      const refused = await app.api(caller("usr_other"), { op: "connections.session.grant", sessionId, service: TRACKER, body: { connectionId: "con_user_other" } });
      expect(refused).toMatchObject({ status: 403, error: { reason: "not_owner" } });
    }
    expect(grants).toEqual([]);
    expect((await app.api(caller("usr_owner"), { op: "connections.session.get", sessionId: "cs_1", service: `cn_${"b".repeat(32)}` })).status).toBe(404);
  });

  it("refuses unknown services, sessions and bodies", async () => {
    const { app } = setup();
    expect((await app.api(caller("usr_owner"), { op: "connections.session.get", sessionId: "cs_1", service: "nope" })).status).toBe(404);
    expect((await app.api(caller("usr_owner"), { op: "connections.session.get", sessionId: "cs_2", service: "gmail" })).status).toBe(404);
    expect((await app.api(caller("usr_owner"), { op: "connections.session.grant", sessionId: "cs_1", service: "gmail", body: { connectionId: "conn_mine", scope: "everyone" } })).status).toBe(400);
  });

  it("matches a user grant under either of the owner's identities", () => {
    const ownerIds = grantOwnerIds({ ownerId: null, ownerUserId: "usr_owner" }, () => "user_owner", () => "U1");
    expect(ownerIds).toEqual(["U1", "user_owner"]);
    const grant = (subject: string) =>
      ({ service: "gmail", provider: "gmail", label: subject, connectionId: subject, connection: { id: subject } as Connection, scope: "user", subject, grantedBy: "", createdAt: "", updatedAt: "" }) as ComputerServiceAttachment;
    const audience = { sessionKey: "cs_1", ownerId: ownerIds[0]!, ownerIds };
    expect(narrowestGrantedConnections([grant("user_owner"), grant("U2")], audience).map((c) => c.id)).toEqual(["user_owner"]);
    expect(narrowestGrantedConnections([grant("U1")], audience).map((c) => c.id)).toEqual(["U1"]);
  });
});

describe("what a published bot asks its owner for (design 031 5)", () => {
  const ask = (over: object = {}) => ({ member: "usr_owner", service: "gmail", bot: "cs_bot", used: [] as string[], ...over });

  it("is the owner's own: what the bot it was made from used, else their first", async () => {
    const { app } = setup("U1");
    expect(await app.toAsk(ask())).toMatchObject({ id: "conn_mine", ownerUserId: "user_owner" });
    expect(await app.toAsk(ask({ used: ["conn_gone", "conn_slack", "conn_mine"] }))).toMatchObject({ id: "conn_slack", ownerUserId: "slack:U1" });
    expect(await app.toAsk(ask({ member: "usr_other" }))).toBe("none");
    expect(await app.toAsk(ask({ service: "linear" }))).toBe("none");
    expect(await app.toAsk(ask({ service: "constructor" }))).toBe("no_service");
    // Its owner has one to give, and is still not asked: a bot's owner is asked for built-in services only.
    expect(await app.toAsk(ask({ service: TRACKER }))).toBe("no_service");
  });

  it("is nothing when this bot has one already, whatever another bot has", async () => {
    expect(await setup("U1", [{ connectionId: "conn_slack", bot: "cs_bot" }]).app.toAsk(ask())).toBe("given");
    expect(await setup("U1", [{ connectionId: "conn_mine", bot: "cs_other" }]).app.toAsk(ask())).toMatchObject({ id: "conn_mine" });
  });
});
