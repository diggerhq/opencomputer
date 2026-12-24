import { env, runInDurableObject, SELF } from "cloudflare:test";
import { SignJWT } from "jose";
import { describe, expect, it } from "vitest";

import type { ComputerDurableObject } from "../src/actors/computer/durable-object.js";
import { hostToken } from "../src/actors/computer/host-link/host-token.js";
import { modelKey } from "../src/actors/computer/held-for-org/model-access/model-key.js";
import { seal } from "../src/crypto/seal.js";
import { CALVIN_PROTOCOL_VERSION } from "../src/host-protocol/frames.js";
import { linkSlack } from "./fixtures/computer-link.js";

/**
 * Work 164 in the real ComputerDurableObject: the organization's ordered fallbacks per provider. Admins add,
 * rename, reorder and remove; every member reads the list; the host's managed route is the first healthy one,
 * and moves down the list when the proxy reports a 429 or a 401 on it, and back up when a limit passes.
 */

const ORIGIN = "https://managedagents.test";
const SECRET = "test-managed-agent-secret-at-least-32-bytes";
const KEY = "sk-ant-api03-fallbackTESTabcdefghijklmnopqrstuvwxyz01-AAAA";
const SUB = "sk-ant-oat01-fallbackTESTabcdefghijklmnopqrstuvwxyz01-BBBB";
const KEY2 = "sk-ant-api03-fallbackTESTabcdefghijklmnopqrstuvwxyz01-CCCC";
const OPENAI = "sk-proj-fallbackTESTabcdefghijklmnopqrstuvwxyz0123_DDDD";

type Stub = DurableObjectStub<ComputerDurableObject>;
const computers = () => (env as unknown as { COMPUTERS: DurableObjectNamespace<ComputerDurableObject> }).COMPUTERS;
const inside = <T>(stub: Stub, fn: (instance: any) => T) => runInDurableObject(stub, fn as never) as Promise<T>;

function nextMessage(socket: WebSocket, type: string): Promise<any> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no ${type} frame`)), 5000);
    const listener = (event: MessageEvent) => {
      const frame = JSON.parse(String(event.data));
      if (frame.t !== type) return;
      clearTimeout(timer);
      socket.removeEventListener("message", listener);
      resolve(frame);
    };
    socket.addEventListener("message", listener);
  });
}

const as = (org: string) => async (role: string, method: string, path = "", body?: unknown) =>
  SELF.fetch(`${ORIGIN}/v1/computer/model-fallbacks${path}`, {
    method,
    headers: {
      "x-opencomputer-agent-token": await new SignJWT({ org_id: org, user_id: `user_${role}`, role, user_name: `${role} person` })
        .setProtectedHeader({ alg: "HS256" })
        .setIssuer("opencomputer-edge")
        .setAudience("managedagents")
        .setSubject(org)
        .setIssuedAt()
        .setExpirationTime("2m")
        .sign(new TextEncoder().encode(SECRET)),
      "content-type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

async function setUp(org: string, team: string): Promise<{ stub: Stub; socket: WebSocket }> {
  const stub = computers().getByName(org);
  await linkSlack(stub, org, { teamId: team, teamName: "Fallbacks", botUserId: `UBOT${team}`, botToken: `xoxb-${team}`, installerUserId: "U0OWNER" });
  await inside(stub, (instance) => {
    // The provider's check (verify-fallback.ts) has no verdict unless a test gives one.
    instance.verifyFallback = async () => "unknown";
    instance.env = {
      ...instance.env,
      OPENCOMPUTER_BILLING: {
        checkAdmission: async () => ({ allowed: true, isHalted: false, haltedAt: null, reason: null, paid: false, modelAccess: null }),
      },
    };
  });
  const upgraded = await SELF.fetch(`${ORIGIN}/v1/computer/host?organizationId=${org}`, {
    headers: { upgrade: "websocket", authorization: `Bearer ${await hostToken("test-computer-host-token-key", org)}` },
  });
  const socket = upgraded.webSocket!;
  socket.accept();
  const welcomed = nextMessage(socket, "welcome");
  const profile = (name: string, harness: Record<string, object> = { claude: {} }) => ({ name, vars: ["token"], harness });
  socket.send(
    JSON.stringify({
      t: "hello",
      protocol: CALVIN_PROTOCOL_VERSION,
      hostId: org,
      version: "test",
      sessions: [],
      journals: [],
      profiles: [profile("anthropic-key"), profile("claude-oauth"), profile("openai-key", { codex: {} })],
    }),
  );
  await welcomed;
  return { stub, socket };
}

describe("the organization's model fallbacks", () => {
  it("admins manage an ordered list per provider; members read it; values never come back", async () => {
    const org = "org_fallbacks_list";
    const { socket } = await setUp(org, "T0FBLIST");
    const call = as(org);

    expect(await (await call("member", "GET")).json<any>()).toEqual({ fallbacks: { anthropic: [], openai: [] }, canManage: false });
    expect((await (await call("admin", "GET")).json<any>()).canManage).toBe(true);

    // Admins only, and each kind checked: a subscription is a setup token, and Codex takes none.
    expect((await call("member", "POST", "/anthropic", { kind: "api_key", key: KEY })).status).toBe(403);
    expect((await call("admin", "POST", "/anthropic", { kind: "api_key", key: SUB })).status).toBe(422);
    expect((await call("admin", "POST", "/anthropic", { kind: "subscription", key: KEY })).status).toBe(422);
    expect((await call("admin", "POST", "/openai", { kind: "subscription", key: SUB })).status).toBe(422);

    const first = await call("admin", "POST", "/anthropic", { kind: "api_key", label: "Main key", key: KEY });
    expect(first.status).toBe(201);
    const a = (await first.json<any>()).fallback;
    expect(a).toMatchObject({ kind: "api_key", label: "Main key", last4: "AAAA", health: "serving", addedBy: "admin person" });
    const b = (await (await call("admin", "POST", "/anthropic", { kind: "subscription", label: "Team Max", key: SUB })).json<any>()).fallback;
    expect(b).toMatchObject({ kind: "subscription", last4: "BBBB", health: "standby" });
    expect((await call("admin", "POST", "/openai", { kind: "api_key", key: OPENAI })).status).toBe(201);

    // Reorder: the subscription first; it serves.
    expect((await call("member", "PUT", "/anthropic/order", { ids: [b.id, a.id] })).status).toBe(403);
    expect((await call("admin", "PUT", "/anthropic/order", { ids: [b.id] })).status).toBe(422);
    const pushed = nextMessage(socket, "credentials");
    const reordered = await call("admin", "PUT", "/anthropic/order", { ids: [b.id, a.id] });
    expect(reordered.status).toBe(200);
    expect((await reordered.json<any>()).fallbacks.map((f: { id: string; health: string }) => [f.id, f.health])).toEqual([
      [b.id, "serving"],
      [a.id, "standby"],
    ]);
    expect((await pushed).models.claude).toMatchObject({ mode: "profile", profile: "claude-oauth", vars: { token: SUB } });

    // Rename, then remove: the key serves again.
    expect((await (await call("admin", "PATCH", `/${a.id}`, { label: "Backup key" })).json<any>()).fallback.label).toBe("Backup key");
    expect((await call("admin", "PATCH", `/${a.id}`, { label: "" })).status).toBe(422);
    const back = nextMessage(socket, "credentials");
    expect((await call("admin", "DELETE", `/${b.id}`)).status).toBe(204);
    expect((await back).models.claude).toMatchObject({ profile: "anthropic-key", vars: { token: KEY } });

    const read = await (await call("member", "GET")).text();
    expect(JSON.parse(read).fallbacks.anthropic).toEqual([expect.objectContaining({ id: a.id, label: "Backup key", health: "serving" })]);
    expect(JSON.parse(read).fallbacks.openai).toEqual([expect.objectContaining({ last4: "DDDD", health: "serving" })]);
    for (const value of [KEY, SUB, OPENAI]) expect(read).not.toContain(value);
    socket.close();
  }, 30_000);

  it("fails over on a 429 or a 401 from the proxy, and returns to the top when the limit passes", async () => {
    const org = "org_fallbacks_failover";
    const { stub, socket } = await setUp(org, "T0FBFAIL");
    const call = as(org);
    const ids: string[] = [];
    for (const [kind, key] of [
      ["api_key", KEY],
      ["subscription", SUB],
      ["api_key", KEY2],
    ] as const)
      ids.push((await (await call("admin", "POST", "/anthropic", { kind, key })).json<any>()).fallback.id);
    const health = async () => (await (await call("member", "GET")).json<any>()).fallbacks.anthropic.map((f: { health: string }) => f.health);
    const observe = (frame: object) => inside(stub, (instance) => instance.fallbackObserved(frame));

    // A 429 on the first key: the subscription serves, and a recovery alarm is set.
    const toSub = nextMessage(socket, "credentials");
    await observe({ key: await modelKey("anthropic-key", { token: KEY }), status: 429, headers: { "retry-after": "120" } });
    expect((await toSub).models.claude).toMatchObject({ profile: "claude-oauth", vars: { token: SUB } });
    expect(await health()).toEqual(["limited", "serving", "standby"]);

    // A plain 429 on a subscription is not its own limit; a rejected unified status is.
    await observe({ key: await modelKey("claude-oauth", { token: SUB }), status: 429, headers: {} });
    expect(await health()).toEqual(["limited", "serving", "standby"]);
    await observe({ key: await modelKey("claude-oauth", { token: SUB }), status: 401 });
    expect(await health()).toEqual(["limited", "invalid", "serving"]);

    // A 401 stays until an admin removes it; an unknown key or a 500 changes nothing.
    await observe({ key: "someone-else", status: 401 });
    await observe({ key: await modelKey("anthropic-key", { token: KEY2 }), status: 500 });
    expect(await health()).toEqual(["limited", "invalid", "serving"]);

    // The limit passes: the alarm pushes the first key again.
    const recovered = nextMessage(socket, "credentials");
    await inside(stub, async (instance) => {
      instance.ctx.storage.sql.exec("UPDATE org_model_fallbacks SET limited_until = ? WHERE id = ?", Date.now() - 1, ids[0]);
      await instance.fallbackRecovered();
    });
    expect((await recovered).models.claude).toMatchObject({ profile: "anthropic-key", vars: { token: KEY } });
    expect(await health()).toEqual(["serving", "invalid", "standby"]);

    // All unhealthy: this free organization is back to the plan refusal.
    await observe({ key: await modelKey("anthropic-key", { token: KEY }), status: 401 });
    const refused = nextMessage(socket, "credentials");
    await observe({ key: await modelKey("anthropic-key", { token: KEY2 }), status: 401 });
    expect((await refused).models.claude).toMatchObject({ mode: "refuse" });
    socket.close();
  }, 30_000);

  it("refuses a key the provider rejects, and keeps a key in on a 401 its own check does not confirm", async () => {
    const org = "org_fallbacks_verify";
    const { stub, socket } = await setUp(org, "T0FBVRFY");
    const call = as(org);
    const answer = (verdict: string) => inside(stub, (instance) => (instance.verifyFallback = async () => verdict));

    await answer("rejected");
    const refused = await call("admin", "POST", "/anthropic", { kind: "api_key", key: KEY });
    expect(refused.status).toBe(422);
    expect((await refused.json<any>()).error.code).toBe("computer_org_fallback_rejected");
    expect((await (await call("member", "GET")).json<any>()).fallbacks.anthropic).toEqual([]);

    await answer("ok");
    expect((await call("admin", "POST", "/anthropic", { kind: "api_key", key: KEY })).status).toBe(201);
    const health = async () => (await (await call("member", "GET")).json<any>()).fallbacks.anthropic.map((f: { health: string }) => f.health);
    const observe = (frame: object) => inside(stub, (instance) => instance.fallbackObserved(frame));
    const keyOf = await modelKey("anthropic-key", { token: KEY });

    // The provider still takes the key: the 401 was not its, and it keeps serving.
    await observe({ key: keyOf, status: 401, body: '{"type":"error","error":{"type":"authentication_error","message":"x"}}' });
    expect(await health()).toEqual(["serving"]);

    // Now the provider rejects it too: invalid (once the minute since it passed is over).
    await answer("rejected");
    await inside(stub, (instance) => instance.fallbacks.passed.clear());
    await observe({ key: keyOf, status: 401 });
    expect(await health()).toEqual(["invalid"]);
    socket.close();
  }, 30_000);

  it("runs an organization out of credits on its healthy fallback, and refuses it without one", async () => {
    const org = "org_fallbacks_halted";
    const { stub, socket } = await setUp(org, "T0FBHALT");
    const call = as(org);
    const admit = () =>
      inside(stub, async (instance) => {
        instance.admission = async () => ({ deliver: false, onPro: true, haltReason: null });
        return instance.admitSpend({ sessionId: "cs_halted", originType: "api" });
      });

    expect(await admit()).toEqual({ refused: "You've used this month's Pro credits." });
    expect((await call("admin", "POST", "/anthropic", { kind: "api_key", key: KEY })).status).toBe(201);
    expect(await admit()).toBe(true);

    // Its only fallback goes invalid: refused again.
    await inside(stub, (instance) => (instance.verifyFallback = async () => "rejected"));
    await inside(stub, async (instance) => instance.fallbackObserved({ key: await modelKey("anthropic-key", { token: KEY }), status: 401 }));
    expect(await admit()).toEqual({ refused: "You've used this month's Pro credits." });
    socket.close();
  }, 30_000);

  it("moves an organization's single key from before work 164 to the top of the list", async () => {
    const org = "org_fallbacks_legacy";
    const { stub } = await setUp(org, "T0FBLEGACY");
    // As it was stored before: one sealed setting, under the old purpose and context.
    await inside(stub, async (instance) => {
      const accountId = instance.setting("accountId");
      instance.put("orgModelKeySealed", await seal(KEY, instance.env.BLUE_CHANNEL_ENCRYPTION_KEY, "org-model-key", `${accountId}\0org-anthropic-api-key`));
      instance.put("orgModelKeyLast4", "AAAA");
      instance.put("orgModelKeySetAt", "2026-11-01T00:00:00.000Z");
      // As if this object had just woken on the new code: the migration runs once per wake.
      instance.fallbacks.migration = undefined;
    });
    // Two calls at once still migrate it once.
    await inside(stub, (instance) => Promise.all([instance.fallbacks.any(), instance.fallbacks.any()]));
    expect((await (await as(org)("member", "GET")).json<any>()).fallbacks.anthropic).toEqual([
      expect.objectContaining({ kind: "api_key", last4: "AAAA", health: "serving" }),
    ]);
    expect(await inside(stub, (instance) => instance.setting("orgModelKeySealed") ?? null)).toBeNull();
  }, 30_000);
});
