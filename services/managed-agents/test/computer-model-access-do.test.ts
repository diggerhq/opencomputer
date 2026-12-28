import { env, runInDurableObject } from "cloudflare:test";
import type { ApiRequest } from "../src/actors/computer/contract.js";
import { describe, expect, it } from "vitest";

import type { ComputerDurableObject } from "../src/actors/computer/durable-object.js";
import { memberId } from "../src/ids/session-ids.js";

type Stub = DurableObjectStub<ComputerDurableObject>;
const computers = () => (env as unknown as { COMPUTERS: DurableObjectNamespace<ComputerDurableObject> }).COMPUTERS;
const inside = <T,>(stub: Stub, fn: (instance: any, state: DurableObjectState) => T) => runInDurableObject(stub, fn as never) as Promise<T>;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until<T>(read: () => T | Promise<T>, done: (value: T) => boolean, what: string): Promise<T> {
  for (let i = 0; i < 150; i += 1) {
    const value = await read();
    if (done(value)) return value;
    await sleep(20);
  }
  throw new Error(`${what} not reached`);
}

it("tracks web sessions on the linked subscription for refreshes and reconnects", async () => {
  const stub = computers().getByName("org_web_subscription_tracking");
  const tracked = await inside(stub, (instance, state) => {
    const member = "usr_01jabcdefghjkmnpqrstvwxyz0";
    const key = "cs_0000000000000001";
    instance.access.agents.view = () => ({ linkedSlackUser: { id: "ULINKED" } });
    state.storage.sql.exec(
      `INSERT INTO sessions (runner_key, team_id, channel_id, thread_ts, title, status, created_at, updated_at,
        session_id, origin_type, owner_user_id)
       VALUES (?, '', '', '', 'Web session', 'busy', 1, 2, ?, 'dashboard', ?)`,
      key, key, member,
    );
    return { session: instance.modelSession(key), live: instance.liveSessions() };
  });
  expect(tracked.session).toMatchObject({ key: "cs_0000000000000001", ownerId: "ULINKED" });
  expect(tracked.live).toEqual([{ ...tracked.session, status: "busy", activeAt: 2 }]);
});

it("routes a web session of a UUID dashboard user on their plan once the dashboard named them (work 157)", async () => {
  const org = "org_web_uuid_subscription";
  const stub = computers().getByName(org);
  const user = "51bc560c-0000-4000-8000-000000000157";
  const member = await memberId(user);
  expect(member).toMatch(/^usr_x/);
  const key = "cs_0000000000000157";
  const route = { mode: "subscription", provider: "claude", owner: `web:${user}`, token: "fixture" };
  const before = await inside(stub, async (instance, state) => {
    state.storage.sql.exec(
      `INSERT INTO sessions (runner_key, team_id, channel_id, thread_ts, title, status, created_at, updated_at, session_id, origin_type, owner_user_id)
       VALUES (?, '', '', '', 'Web session', 'idle', 1, 2, ?, 'dashboard', ?)`,
      key, key, member,
    );
    instance.deliveries = [];
    instance.access.models.forDelivery = async (session: { ownerId: string }, poster: string) => {
      instance.deliveries.push({ owner: session.ownerId, poster });
      return { route };
    };
    instance.frames = [];
    instance.send = (frame: unknown) => (instance.frames.push(frame), true);
    instance.apiHost = () => ({ features: [] });
    return instance.modelSession(key);
  });
  // Before the dashboard named the user, nothing maps the hashed member back.
  expect(before).toBeUndefined();

  await inside(stub, (instance) => instance.overview(org, user));
  await inside(stub, (instance) => instance.api.onHostFrame({ t: "wake", sessionId: key }));
  const sent = await until(
    () => inside(stub, (instance) => instance.frames as Array<{ t: string; model?: unknown; session?: { harness?: string } }>),
    (frames) => frames.some((f) => f.t === "start"),
    "start",
  );
  const deliveries = await inside(stub, (instance) => instance.deliveries);
  expect(deliveries).toEqual([{ owner: `web:${user}`, poster: `web:${user}` }]);
  expect(sent.find((f) => f.t === "model")).toMatchObject({ model: route });
  expect(sent.find((f) => f.t === "start")).toMatchObject({ session: { harness: "claude" } });
  expect(await inside(stub, (instance) => instance.modelSession(key))).toMatchObject({ key, ownerId: `web:${user}` });
});

describe("vault secrets for API sessions", () => {
  const LINKED = "usr_01jabcdefghjkmnpqrstvwxyz0";
  const UNLINKED = "usr_01jabcdefghjkmnpqrstvwxyz1";
  const A = "cs_00000000000000a1";
  const B = "cs_00000000000000b1";
  const SYSTEM = { id: "system", surface: "system" };

  /** Two live API sessions (one linked to Slack user U_LINKED, one not), one Slack thread of U_SLACK; sent frames collected. */
  async function seeded(org: string) {
    const stub = computers().getByName(org);
    await inside(stub, async (instance, state) => {
      instance.access.agents.view = (user: string) => (user === "user_01JABCDEFGHJKMNPQRSTVWXYZ0" ? { linkedSlackUser: { id: "U_LINKED" } } : {});
      for (const [key, member] of [[A, LINKED], [B, UNLINKED]]) {
        state.storage.sql.exec(
          `INSERT INTO sessions (runner_key, team_id, channel_id, thread_ts, title, status, created_at, updated_at, session_id, origin_type, owner_user_id)
           VALUES (?, '', '', '', 'API session', 'idle', 1, 2, ?, 'opc', ?)`,
          key, key, member,
        );
      }
      state.storage.sql.exec(
        "INSERT INTO sessions (runner_key, team_id, channel_id, thread_ts, owner_id, title, status, created_at, updated_at, session_id) VALUES ('T1:C1:1.2', 'T1', 'C1', '1.2', 'U_SLACK', 'Slack thread', 'idle', 1, 2, 'cs_00000000000000s1')",
      );
      instance.frames = [];
      instance.send = (frame: unknown) => (instance.frames.push(frame), true);
      instance.bind(org);
      // A welcomed host, as far as the session API can tell.
      instance.apiHost = () => ({ features: [] });
      await instance.secrets.put("workspace", "*", "ORG_TOKEN", "org-fixture", false, SYSTEM);
      await instance.secrets.put("workspace", "*", "SHARED", "from-workspace", false, SYSTEM);
      await instance.secrets.put("user", "U_LINKED", "USER_KEY", "linked-fixture", false, SYSTEM);
      await instance.secrets.put("user", "U_LINKED", "SHARED", "from-user", false, SYSTEM);
      await instance.secrets.put("user", "U_SLACK", "SLACK_KEY", "slack-fixture", false, SYSTEM);
      await instance.secrets.put("session", A, "SESSION_KEY", "session-fixture", false, SYSTEM);
      instance.frames = [];
    });
    return stub;
  }
  const frames = (stub: Stub) => inside(stub, (instance) => instance.frames as Array<{ t: string; sessionKey?: string; session?: { key: string }; secrets?: Array<{ name: string; value: string; scope: string }> }>);
  const named = (secrets: Array<{ name: string; scope: string }> | undefined) => (secrets ?? []).map((s) => `${s.scope}:${s.name}`).sort();

  it("start for an API session carries workspace and session secrets, and the linked owner's user secrets (narrowest winning)", async () => {
    const stub = await seeded("org_api_secrets_start");
    await inside(stub, (instance) => instance.api.onHostFrame({ t: "wake", sessionId: A }));
    await inside(stub, (instance) => instance.api.onHostFrame({ t: "wake", sessionId: B }));
    const starts = await until(async () => (await frames(stub)).filter((f) => f.t === "start"), (s) => s.length === 2, "two starts");
    const of = (key: string) => starts.find((s) => s.session?.key === key)!;
    expect(named(of(A).secrets)).toEqual(["session:SESSION_KEY", "user:SHARED", "user:USER_KEY", "workspace:ORG_TOKEN"]);
    expect(of(A).secrets!.find((s) => s.name === "SHARED")!.value).toBe("from-user");
    // Unlinked: no one's user scope, the workspace's value.
    expect(named(of(B).secrets)).toEqual(["workspace:ORG_TOKEN", "workspace:SHARED"]);
  });

  it("a web form write preserves scope resolution for pushes and later starts", async () => {
    const org = "org_api_secret_form";
    const stub = await seeded(org);
    const caller: ApiRequest = {
      principal: { org, subject: LINKED, kind: "member", via: "dashboard", scopes: ["secrets:write"], audiences: ["org", `member:${LINKED}`], admin: false, credential: { id: "ck_form", expiresAt: null } },
      name: "Owner",
      email: null,
      client: null,
      requestId: "req_form",
    };
    const write = (sessionId: string) => inside(stub, (instance) => instance.computerApi(org, caller, {
      op: "secrets.session.put", sessionId, name: "FORM_TOKEN", body: { value: "form-fixture" },
    }));
    expect(await write(A)).toEqual({ status: 204 });
    const pushed = (await frames(stub)).filter((f) => f.t === "secrets");
    expect(pushed.map((f) => f.sessionKey)).toEqual([A]);
    expect(named(pushed[0]?.secrets)).toEqual(["session:FORM_TOKEN", "session:SESSION_KEY", "user:SHARED", "user:USER_KEY", "workspace:ORG_TOKEN"]);
    await inside(stub, (instance) => instance.api.onHostFrame({ t: "wake", sessionId: A }));
    const starts = await until(async () => (await frames(stub)).filter((f) => f.t === "start"), (s) => s.length === 1, "form session start");
    expect(named(starts[0]?.secrets)).toEqual(named(pushed[0]?.secrets));
    expect(await write("cs_00000000000000ff")).toMatchObject({ status: 404, error: { code: "session_not_found" } });
    const op = (o: Record<string, unknown>) => inside(stub, (instance) => instance.computerApi(org, caller, o as never));
    const listed = await op({ op: "secrets.session.list", sessionId: A });
    expect((listed.body as { secrets: Array<{ name: string }> }).secrets.map((x) => x.name)).toEqual(["FORM_TOKEN", "SESSION_KEY"]);
    expect(JSON.stringify(listed)).not.toContain("form-fixture");
    expect(await op({ op: "secrets.session.delete", sessionId: A, name: "FORM_TOKEN" })).toEqual({ status: 204 });
    expect(await op({ op: "secrets.session.list", sessionId: "cs_00000000000000ff" })).toMatchObject({ status: 404, error: { code: "session_not_found" } });
    expect(await op({ op: "secrets.session.delete", sessionId: "cs_00000000000000ff", name: "FORM_TOKEN" })).toMatchObject({ status: 404, error: { code: "session_not_found" } });
  });

  it("the computer read answers the machine and the thread's runner, and never wakes the machine (work 026, 7.3)", async () => {
    const org = "org_api_computer_read";
    const stub = await seeded(org);
    const caller: ApiRequest = {
      principal: { org, subject: LINKED, kind: "member", via: "dashboard", scopes: ["sessions:read"], audiences: ["org", `member:${LINKED}`], admin: false, credential: { id: "ck_read", expiresAt: null } },
      name: "Owner",
      email: null,
      client: null,
      requestId: "req_read",
    };
    const before = await inside(stub, (instance) => instance.lifecycle.row());
    const read = await inside(stub, (instance) => instance.computerApi(org, caller, { op: "session.computer", sessionId: A }));
    expect(read).toEqual({ status: 200, body: { computer: { machine: null, thread: { runner: "idle", activeTurnId: null, model: null, effort: null, mode: null, workspace: "/workspace" } } } });
    expect(await inside(stub, (instance) => instance.computerApi(org, caller, { op: "session.computer", sessionId: "cs_00000000000000ff" }))).toMatchObject({ status: 200, body: { computer: { thread: null } } });
    expect(await inside(stub, (instance) => instance.lifecycle.row())).toEqual(before);
    expect(await frames(stub)).toEqual([]);
  });

  it("pushSecrets reaches API sessions with no Slack owner, by linked owner too; Slack sessions as before", async () => {
    const stub = await seeded("org_api_secrets_push");
    await inside(stub, (instance) => instance.pushSecrets({}));
    const all = (await frames(stub)).filter((f) => f.t === "secrets");
    const of = (key: string) => all.find((f) => f.sessionKey === key);
    expect(named(of(A)?.secrets)).toEqual(["session:SESSION_KEY", "user:SHARED", "user:USER_KEY", "workspace:ORG_TOKEN"]);
    expect(named(of(B)?.secrets)).toEqual(["workspace:ORG_TOKEN", "workspace:SHARED"]);
    expect(named(of("T1:C1:1.2")?.secrets)).toEqual(["user:SLACK_KEY", "workspace:ORG_TOKEN", "workspace:SHARED"]);

    // A user secret of U_LINKED changed: their linked API session, not the unlinked one nor U_SLACK's thread.
    await inside(stub, (instance) => ((instance.frames = []), instance.pushSecrets({ owner: "U_LINKED" })));
    expect((await frames(stub)).map((f) => f.sessionKey)).toEqual([A]);
  });
});
