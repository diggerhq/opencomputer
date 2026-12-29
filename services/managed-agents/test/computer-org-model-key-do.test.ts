import { env, runInDurableObject, SELF } from "cloudflare:test";
import { SignJWT } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ComputerDurableObject } from "../src/actors/computer/durable-object.js";
import { hostToken } from "../src/actors/computer/host-link/host-token.js";
import {
  OPENAI_KEY_PROFILE,
  modelKey,
  orgCodexRoute,
} from "../src/actors/computer/held-for-org/model-access/model-key.js";
import { linkSlack } from "./fixtures/computer-link.js";
import { personFor } from "../src/host-protocol/person.js";
import type { CalvinSessionSpec } from "../src/host-protocol/session.js";
import { sessionIdFor } from "../src/ids/slack-ids.js";
import { memberId } from "../src/ids/session-ids.js";

/**
 * The organization's Anthropic API key in the real ComputerDurableObject: an admin sets it, every member
 * reads its last four characters, the host's managed route spends it, and `model.route_resolved` names
 * which credential a turn ran on. The key itself never reaches a log line, a telemetry event, a read or
 * the host's credentials: only the route variable the host's model proxy holds.
 */

const ORIGIN = "https://managedagents.test";
const SECRET = "test-managed-agent-secret-at-least-32-bytes";
const ORG = "org_model_key";
const TEAM = "T0ORGKEY";
const KEY = "sk-ant-api03-orgkeyTESTabcdefghijklmnopqrstuvwxyz0123-9Q7Z";
const OPENAI = "sk-proj-orgkeyTESTabcdefghijklmnopqrstuvwxyz0123_4H2K";

type Stub = DurableObjectStub<ComputerDurableObject>;
type Event = Record<string, any> & { event_name: string; data: string };
const computers = () =>
  (
    env as unknown as {
      COMPUTERS: DurableObjectNamespace<ComputerDurableObject>;
    }
  ).COMPUTERS;
const inside = <T>(stub: Stub, fn: (instance: any) => T) =>
  runInDurableObject(stub, fn as never) as Promise<T>;

async function events(): Promise<Event[]> {
  const response = await fetch("https://orgkey.tinybird.test/__posts");
  return (
    (await response.json()) as { posts: Array<{ lines: Event[] }> }
  ).posts.flatMap((post) => post.lines);
}

async function until<T>(
  read: () => Promise<T>,
  done: (value: T) => boolean,
  what: string,
): Promise<T> {
  for (let i = 0; i < 150; i += 1) {
    const value = await read();
    if (done(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`never: ${what}`);
}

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

const assertion = (role: string) =>
  new SignJWT({ org_id: ORG, user_id: `user_${role}`, role })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuer("opencomputer-edge")
    .setAudience("managedagents")
    .setSubject(ORG)
    .setIssuedAt()
    .setExpirationTime("2m")
    .sign(new TextEncoder().encode(SECRET));

/** GET reads both keys; PUT and DELETE name the provider they write. */
async function call(
  role: string,
  method: string,
  body?: unknown,
  provider = "anthropic",
): Promise<Response> {
  return SELF.fetch(
    `${ORIGIN}/v1/computer/model-key${method === "GET" ? "" : `/${provider}`}`,
    {
      method,
      headers: {
        "x-opencomputer-agent-token": await assertion(role),
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
  );
}

const profile = (
  name: string,
  harness: Record<string, object> = { claude: {} },
) => ({ name, vars: ["token"], harness });
const none = { set: false };

async function thread(teamId: string, threadTs: string) {
  const key = `${teamId}:C1:${threadTs}`;
  return {
    kind: "thread", key, sessionId: await sessionIdFor(key), teamId, channel: "C1", threadTs,
    owner: personFor("U0OWNER"), title: "Model route", mode: "default",
  } satisfies CalvinSessionSpec;
}

describe("the organization's Anthropic API key", () => {
  const logged: string[] = [];
  beforeEach(() => {
    for (const level of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        logged.push(
          args
            .map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg)))
            .join(" "),
        );
      });
    }
  });
  afterEach(() => vi.restoreAllMocks());

  it("is set by an admin only, read as its last four, routed as the managed model, and never leaks", async () => {
    const stub = computers().getByName(ORG);
    await linkSlack(stub, ORG, {
      teamId: TEAM,
      teamName: "Org key",
      botUserId: "UBOTKEY",
      botToken: "xoxb-org-key-token",
      installerUserId: "U0OWNER",
    });
    await inside(stub, (instance) => {
      instance.env = {
        ...instance.env,
        OPENCOMPUTER_BILLING: {
          checkAdmission: async () => ({
            allowed: true,
            isHalted: false,
            haltedAt: null,
            reason: null,
            paid: false,
            modelAccess: null,
          }),
        },
      };
    });

    // The host, before any key: the platform's shared key.
    const upgraded = await SELF.fetch(
      `${ORIGIN}/v1/computer/host?organizationId=${ORG}`,
      {
        headers: {
          upgrade: "websocket",
          authorization: `Bearer ${await hostToken("test-computer-host-token-key", ORG)}`,
        },
      },
    );
    const socket = upgraded.webSocket!;
    socket.accept();
    const frames: string[] = [];
    socket.addEventListener("message", (event: MessageEvent) =>
      frames.push(String(event.data)),
    );
    const welcomed = nextMessage(socket, "welcome");
    socket.send(
      JSON.stringify({
        t: "hello",
        protocol: 8,
        hostId: ORG,
        version: "test",
        sessions: [],
        journals: [],
        profiles: [
          profile("anthropic-key"),
          profile("openrouter"),
          profile(OPENAI_KEY_PROFILE, { codex: {} }),
        ],
      }),
    );
    await welcomed;

    expect(await (await call("member", "GET")).json()).toEqual({
      keys: { anthropic: none, openai: none },
    });

    // A member may not set it; an admin may not set something that is not an Anthropic API key.
    const refused = await call("member", "PUT", { key: KEY });
    expect(refused.status).toBe(403);
    expect((await call("member", "DELETE")).status).toBe(403);
    expect(
      (
        await call("admin", "PUT", {
          key: "sk-or-v1-abcdefghijklmnopqrstuvwxyz",
        })
      ).status,
    ).toBe(422);
    expect(await (await call("member", "GET")).json()).toEqual({
      keys: { anthropic: none, openai: none },
    });

    // An admin sets it: the host gets it as its managed route at once, on the Anthropic key profile.
    const pushed = nextMessage(socket, "credentials");
    const set = await call("admin", "PUT", { key: `  ${KEY}\n` });
    expect(set.status).toBe(200);
    const setBody = await set.text();
    expect(JSON.parse(setBody)).toMatchObject({
      key: { set: true, last4: "9Q7Z" },
    });
    const credentials = await pushed;
    expect(credentials.models).toEqual({
      claude: {
        mode: "profile",
        profile: "anthropic-key",
        vars: { token: KEY },
        key: await modelKey("anthropic-key", { token: KEY }),
      },
    });
    expect(JSON.stringify(credentials.credentials)).not.toContain(KEY);

    const read = await (await call("member", "GET")).text();
    expect(JSON.parse(read)).toMatchObject({
      keys: { anthropic: { set: true, last4: "9Q7Z" }, openai: none },
    });

    // Stored sealed, never in the clear.
    const stored = await inside(stub, (instance) => {
      const rows = [...instance.ctx.storage.sql.exec("SELECT sealed, last4 FROM org_model_fallbacks WHERE provider = 'anthropic'")] as Array<{ sealed: string; last4: string }>;
      return [rows[0]?.sealed, rows[0]?.last4];
    });
    expect(stored[0]).toBeTruthy();
    expect(stored[0]).not.toContain(KEY);
    expect(stored[1]).toBe("9Q7Z");

    const orgKey = await thread(TEAM, "1.1");
    const personal = await thread(TEAM, "2.1");
    const free = await thread(TEAM, "3.1");
    const platform = await thread(TEAM, "4.1");
    // Which credential a turn ran on: the org key without a subscription, the member's sub with one.
    await inside(stub, (instance) => {
      instance.routeResolved(orgKey, { reason: "no_subscription" });
      instance.routeResolved(personal, {
        model: {
          mode: "profile",
          profile: "claude-oauth",
          vars: { token: "sk-ant-oat01-member" },
          key: "k",
        },
        reason: "subscription",
      });
    });
    const resolved = (
      await until(
        events,
        (all) =>
          all.filter((e) => e.event_name === "model.route_resolved").length >=
          2,
        "model.route_resolved",
      )
    ).filter((e) => e.event_name === "model.route_resolved");
    expect(
      resolved.map((e) => [e.session_key, e.surface, JSON.parse(e.data).credential]),
    ).toEqual(
      expect.arrayContaining([
        [orgKey.sessionId, "slack", "org_api_key"],
        [personal.sessionId, "slack", "personal_sub"],
      ]),
    );

    // An admin clears it: this free organization is back to the plan refusal, and its turns spend nothing.
    const back = nextMessage(socket, "credentials");
    expect((await call("admin", "DELETE")).status).toBe(204);
    expect((await back).models.claude).toMatchObject({ mode: "refuse" });
    expect(await (await call("member", "GET")).json()).toEqual({
      keys: { anthropic: none, openai: none },
    });
    await inside(stub, (instance) =>
      instance.routeResolved(free, { reason: "no_subscription" }),
    );
    const fallback = await until(
      events,
      (all) =>
        all.some(
          (e) =>
            e.event_name === "model.route_resolved" &&
            e.session_key === free.sessionId,
        ),
      "refusal",
    );
    expect(
      JSON.parse(
        fallback.find(
          (e) =>
            e.session_key === free.sessionId &&
            e.event_name === "model.route_resolved",
        )!.data,
      ).credential,
    ).toBe("none");

    // Nowhere but the host's route variable: not a read, a log line, a telemetry event or another frame.
    expect(setBody).not.toContain(KEY);
    expect(read).not.toContain(KEY);
    // The spy sees the object's log lines: the set and the clear are there, without the key.
    expect(logged.join("\n")).toContain("computer.org_model_key_set");
    expect(logged.join("\n")).toContain("computer.org_model_key_cleared");
    expect(logged.join("\n")).not.toContain(KEY);
    expect(logged.join("\n")).not.toContain(KEY.slice(0, -4));
    expect(JSON.stringify(await events())).not.toContain(KEY.slice(0, -4));
    const withKey = frames.filter((frame) => frame.includes(KEY));
    for (const frame of withKey) {
      const parsed = JSON.parse(frame);
      expect(JSON.stringify({ ...parsed, models: undefined })).not.toContain(
        KEY,
      );
    }

    // A paid organization without the key: the platform's shared key, and turns name the platform fallback.
    await inside(stub, async (instance) => {
      instance.env = {
        ...instance.env,
        OPENCOMPUTER_BILLING: {
          checkAdmission: async () => ({
            allowed: true,
            isHalted: false,
            haltedAt: null,
            reason: null,
            paid: true,
            modelAccess: null,
          }),
        },
      };
      await instance.needsSubscription(true);
      instance.routeResolved(platform, { reason: "no_subscription" });
    });
    const paid = await until(
      events,
      (all) =>
        all.some(
          (e) =>
            e.event_name === "model.route_resolved" &&
            e.session_key === platform.sessionId,
        ),
      "paid",
    );
    expect(
      JSON.parse(
        paid.find(
          (e) =>
            e.session_key === platform.sessionId &&
            e.event_name === "model.route_resolved",
        )!.data,
      ).credential,
    ).toBe("platform_fallback");
    socket.close();
  }, 30_000);

  it("the OpenAI key: admin-only, an API key only, sealed apart, read as its last four, spent on Codex threads only", async () => {
    const org = `${ORG}_openai`;
    const stub = computers().getByName(org);
    await linkSlack(stub, org, {
      teamId: "T0OAIKEY",
      teamName: "Org OpenAI key",
      botUserId: "UBOTOAI",
      botToken: "xoxb-org-openai-token",
      installerUserId: "U0OWNER",
    });
    await inside(stub, (instance) => {
      instance.env = {
        ...instance.env,
        OPENCOMPUTER_BILLING: {
          checkAdmission: async () => ({
            allowed: true,
            isHalted: false,
            haltedAt: null,
            reason: null,
            paid: false,
            modelAccess: null,
          }),
        },
      };
    });
    const as = async (role: string, method: string, body?: unknown) =>
      SELF.fetch(
        `${ORIGIN}/v1/computer/model-key${method === "GET" ? "" : "/openai"}`,
        {
          method,
          headers: {
            "x-opencomputer-agent-token": await new SignJWT({
              org_id: org,
              user_id: `user_${role}`,
              role,
            })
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
        },
      );

    expect((await as("member", "PUT", { key: OPENAI })).status).toBe(403);
    expect((await as("member", "DELETE")).status).toBe(403);
    // A ChatGPT login or an access token is not an OpenAI API key.
    for (const wrong of [
      "sk-short",
      "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ4In0.c2ln",
      '{"tokens":{"refresh_token":"rt_x"}}',
    ]) {
      const refused = await as("admin", "PUT", { key: wrong });
      expect(refused.status).toBe(422);
      expect(await refused.json()).toMatchObject({
        error: { code: "computer_org_key_format" },
      });
    }
    expect(await (await as("member", "GET")).json()).toEqual({
      keys: { anthropic: none, openai: none },
    });
    expect(
      await inside(stub, (instance) => instance.needsSubscription(true)),
    ).toBe(true);

    const set = await as("admin", "PUT", { key: ` ${OPENAI}\n` });
    expect(set.status).toBe(200);
    const setBody = await set.text();
    expect(JSON.parse(setBody)).toMatchObject({
      key: { set: true, last4: "4H2K" },
    });
    const read = await (await as("member", "GET")).text();
    expect(JSON.parse(read)).toMatchObject({
      keys: { anthropic: none, openai: { set: true, last4: "4H2K" } },
    });

    // Sealed as an OpenAI fallback; the Anthropic list is untouched.
    const stored = await inside(stub, (instance) => {
      const rows = [...instance.ctx.storage.sql.exec("SELECT sealed, last4 FROM org_model_fallbacks WHERE provider = 'openai'")] as Array<{ sealed: string; last4: string }>;
      return [rows[0]?.sealed, rows[0]?.last4, ([...instance.ctx.storage.sql.exec("SELECT sealed, last4 FROM org_model_fallbacks WHERE provider = 'anthropic'")]).length > 0];
    });
    expect(stored[0]).toBeTruthy();
    expect(stored[0]).not.toContain(OPENAI);
    expect(stored[1]).toBe("4H2K");
    expect(stored[2]).toBeFalsy();
    // A free organization with only an OpenAI key is no longer told to connect a subscription.
    expect(
      await inside(stub, (instance) => instance.needsSubscription(true)),
    ).toBe(false);

    // The route Codex threads get: the host's openai-key profile with the key, only once the host lists it.
    const route = await inside(stub, async (instance) =>
      orgCodexRoute(
        instance.liveHost()?.profiles,
        await instance.orgModelKey("openai"),
      ),
    );
    expect(route).toBeUndefined();
    const upgraded = await SELF.fetch(
      `${ORIGIN}/v1/computer/host?organizationId=${org}`,
      {
        headers: {
          upgrade: "websocket",
          authorization: `Bearer ${await hostToken("test-computer-host-token-key", org)}`,
        },
      },
    );
    const socket = upgraded.webSocket!;
    socket.accept();
    const welcomed = nextMessage(socket, "welcome");
    socket.send(
      JSON.stringify({
        t: "hello",
        protocol: 8,
        hostId: org,
        version: "test",
        sessions: [],
        journals: [],
        profiles: [
          profile("anthropic-key"),
          profile(OPENAI_KEY_PROFILE, { codex: {} }),
        ],
      }),
    );
    await welcomed;
    const codex = await inside(stub, async (instance) =>
      orgCodexRoute(
        instance.liveHost()?.profiles,
        await instance.orgModelKey("openai"),
      ),
    );
    expect(codex).toEqual({
      mode: "profile",
      profile: OPENAI_KEY_PROFILE,
      vars: { token: OPENAI },
      key: await modelKey(OPENAI_KEY_PROFILE, { token: OPENAI }),
    });

    // A Codex turn on it names the org key.
    const codexThread = await thread("T0OAIKEY", "1.1");
    await inside(stub, (instance) =>
      instance.routeResolved(codexThread, {
        model: codex,
        reason: "no_subscription",
      }),
    );
    const resolved = await until(
      events,
      (all) =>
        all.some(
          (e) =>
            e.event_name === "model.route_resolved" &&
            e.session_key === codexThread.sessionId,
        ),
      "codex route",
    );
    expect(
      JSON.parse(
        resolved.find(
          (e) =>
            e.session_key === codexThread.sessionId &&
            e.event_name === "model.route_resolved",
        )!.data,
      ).credential,
    ).toBe("org_api_key");

    expect((await as("admin", "DELETE")).status).toBe(204);
    expect(await (await as("member", "GET")).json()).toEqual({
      keys: { anthropic: none, openai: none },
    });
    expect(
      await inside(stub, async (instance) =>
        orgCodexRoute(
          instance.liveHost()?.profiles,
          await instance.orgModelKey("openai"),
        ),
      ),
    ).toBeUndefined();

    expect(setBody).not.toContain(OPENAI);
    expect(read).not.toContain(OPENAI);
    expect(logged.join("\n")).toContain("computer.org_model_key_set");
    expect(logged.join("\n")).not.toContain(OPENAI.slice(0, -4));
    expect(JSON.stringify(await events())).not.toContain(OPENAI.slice(0, -4));
    socket.close();
  }, 30_000);
});

describe("an API key on the org's model keys and fallbacks", () => {
  /** An admin's API key naming `scopes`, as the edge asserts it (principal.ts). */
  const keyCall = async (scopes: string[], method: string, path: string, body?: unknown) =>
    SELF.fetch(`${ORIGIN}/v1/computer${path}`, {
      method,
      headers: {
        "x-opencomputer-agent-token": await new SignJWT({
          org_id: ORG,
          user_id: "user_admin",
          role: "admin",
          oc_principal: {
            org: ORG,
            subject: await memberId("user_admin"),
            kind: "key",
            via: "api",
            scopes,
            audiences: ["org"],
            admin: true,
            credential: { id: "key_1", expiresAt: null },
          },
        })
          .setProtectedHeader({ alg: "HS256" })
          .setIssuer("opencomputer-edge")
          .setAudience("managedagents")
          .setSubject(ORG)
          .setIssuedAt()
          .setExpirationTime("2m")
          .sign(new TextEncoder().encode(SECRET)),
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  it("changes them only with sessions:write, and reads them with sessions:read", async () => {
    for (const [method, path] of [
      ["PUT", "/model-key/anthropic"],
      ["DELETE", "/model-key/openai"],
      ["PUT", "/model-fallbacks/anthropic/order"],
      ["DELETE", "/model-fallbacks/fb_0123456789abcdef"],
      ["POST", "/model-fallbacks/openai"],
    ] as const) {
      const r = await keyCall(["sessions:read"], method, path, method === "PUT" ? { key: "sk-ant-x", ids: [] } : undefined);
      expect(r.status, `${method} ${path}`).toBe(403);
      expect(await r.text()).toContain("sessions:write");
    }
    expect((await keyCall(["asks:answer"], "GET", "/model-key")).status).toBe(403);
    const read = await keyCall(["sessions:read"], "GET", "/model-key");
    expect(read.status).toBe(200);
    expect((await keyCall(["sessions:write"], "DELETE", "/model-key/openai")).status).not.toBe(403);
  });
});
