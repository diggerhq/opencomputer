// `edge.request` (work 216): one event per computer request at the edge, for every
// door, labelled with who answered it. Refusals made here are `upstream: edge`.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import worker, { type Env } from "./index";
import { forgetUnknownCallers, UNKNOWN_EVERY_MS } from "./computer_telemetry";
import { signJWT } from "./jwt";
import { mintSessionKey } from "./session_key";

const ORIGIN = "https://app.opencomputer.dev";
const BLUE = "https://managedagents.test";
const TB = "https://tb.test";
const ORG = "org_edge";
const SECRET = "test-session-secret";

function testEnv(): Env {
  return {
    OPENCOMPUTER_DB: { prepare: () => { throw new Error("no database in these tests"); } },
    SESSIONS_KV: {},
    CREDIT_ACCOUNT: {},
    SESSION_JWT_SECRET: SECRET,
    WORKER_ENV: "test",
    MANAGED_AGENTS_API_URL: BLUE,
    OC_MANAGED_AGENTS_SECRET: "assert-secret",
    COMPUTER_ENABLED_FOR_ALL: "true",
    TINYBIRD_API_URL: TB,
    TINYBIRD_APPEND_TOKEN: "tb-test",
  } as unknown as Env;
}

/** Calls the worker with blue answering 200, and returns the `edge.request` events it sent. */
async function call(req: Request, blue: () => Response = () => Response.json({ ok: true })) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
    if (String(input).startsWith(TB)) return new Response("{}", { status: 202 });
    // The edge asking whom a session's key acts as (session_door.ts), never the request passed on.
    if (String(input) === `${BLUE}/v1/me`) return Response.json({ organizationId: ORG });
    return blue();
  });
  vi.stubGlobal("fetch", fetchMock);
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil: (p: Promise<unknown>) => pending.push(p),
    passThroughOnException: () => {},
  } as unknown as ExecutionContext;
  const res = await worker.fetch(req, testEnv(), ctx);
  await Promise.all(pending);
  const posts = fetchMock.mock.calls.filter(([u]) => String(u).startsWith(TB));
  const events = posts.map(([, init]) => JSON.parse(String((init as RequestInit).body)));
  const toBlue = fetchMock.mock.calls.filter(([u]) => String(u).startsWith(BLUE) && String(u) !== `${BLUE}/v1/me`).length;
  return { res, events, data: events.map((e) => JSON.parse(e.data)), toBlue };
}

const sessionKey = async () => (await mintSessionKey(SECRET, ORG, "cs_0123456789abcdef")).key;

beforeEach(() => forgetUnknownCallers());

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("edge.request", () => {
  it("labels a call blue answered as blue", async () => {
    const { res, events, data } = await call(
      new Request(`${ORIGIN}/api/managed-agents/computer/me`, { headers: { "x-api-key": await sessionKey() } }),
    );
    expect(res.status).toBe(200);
    expect(events).toHaveLength(1);
    expect(events[0].event_name).toBe("edge.request");
    expect(events[0].org_id).toBe(ORG);
    expect(data[0]).toMatchObject({ door: "api", upstream: "blue", auth: "ok", status: 200 });
  });

  it("labels the edge's grant refusal as the edge's, with auth scope", async () => {
    const { res, data, toBlue } = await call(
      new Request(`${ORIGIN}/api/managed-agents/v1/computer/service-connections`, {
        method: "PUT",
        headers: { "x-api-key": await sessionKey(), "content-type": "application/json" },
        body: "{}",
      }),
    );
    expect(res.status).toBe(403);
    expect(toBlue).toBe(0);
    expect(data[0]).toMatchObject({ door: "v1", upstream: "edge", auth: "scope", status: 403 });
  });

  it.each([
    ["no key", {}, "missing"],
    ["a bad key", { "x-api-key": "osb_s1_not.a.key" }, "invalid"],
  ])("reports the v1 mount's 401 for %s", async (_, headers, auth) => {
    const { res, data, events } = await call(
      new Request(`${ORIGIN}/api/managed-agents/v1/computer/me?secret=x`, { headers: headers as HeadersInit }),
    );
    expect(res.status).toBe(401);
    expect(data[0]).toMatchObject({ door: "v1", upstream: "edge", auth, status: 401, route: "me" });
    // Route templates only: no path values, query strings or credentials.
    expect(JSON.stringify(events[0])).not.toMatch(/secret=x|not\.a\.key/);
  });

  it("reports the v1 mount's own 404 as the edge's", async () => {
    const { res, data, toBlue } = await call(
      new Request(`${ORIGIN}/api/managed-agents/v1/computer/me`, { headers: { "x-api-key": await sessionKey() } }),
    );
    expect(res.status).toBe(404);
    expect(toBlue).toBe(0);
    expect(data[0]).toMatchObject({ door: "v1", upstream: "edge", auth: "ok", via: "key", status: 404 });
  });

  it.each([
    ["/computer/slack/events", "slack", "slack_events"],
    ["/computer/slack/interactivity", "slack", "slack_interactivity"],
    ["/computer/slack/apps/sealed.token/events", "slack", "slack_apps_events"],
    ["/computer/slack/apps/sealed.token/interactivity", "slack", "slack_apps_interactivity"],
  ])("reports Slack's %s", async (path, door, route) => {
    const { data } = await call(
      new Request(`${ORIGIN}/api/managed-agents${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }),
    );
    expect(data).toHaveLength(1);
    expect(data[0]).toMatchObject({ door, route });
    expect(JSON.stringify(data)).not.toContain("sealed.token");
  });

  it.each([
    ["/computer/connect", "connect"],
    ["/computer/agent/connect", "agent_connect"],
    ["/computer/slack/callback", "slack_callback"],
    ["/computer/slack/apps/callback", "slack_apps_callback"],
  ])("reports %s", async (path, route) => {
    const { data, events } = await call(new Request(`${ORIGIN}/api/managed-agents${path}?code=the-code&state=the-state`));
    expect(data).toHaveLength(1);
    expect(data[0].route).toBe(route);
    expect(JSON.stringify(events[0])).not.toMatch(/the-code|the-state/);
  });

  it("tells the backend who is signed in where Slack's Allow page comes back, and hands over no cookie", async () => {
    const back = async (cookie?: string) => {
      await call(new Request(`${ORIGIN}/api/managed-agents/computer/slack/apps/callback?code=c&state=s`, cookie ? { headers: { cookie } } : {}));
      const asked = vi.mocked(fetch).mock.calls.find(([u]) => String(u).startsWith(BLUE))!;
      return new Headers((asked[1] as RequestInit).headers);
    };
    const session = await signJWT(SECRET, { iss: "opensandbox-session", sub: "user_a", user_id: "user_a", org_id: ORG, plan: "free", iat: 1, exp: Math.floor(Date.now() / 1000) + 60 });
    const signedIn = await back(`oc_session=${session}`);
    expect(JSON.parse(atob(signedIn.get("x-opencomputer-agent-token")!.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/")))).toMatchObject({ org_id: ORG, user_id: "user_a" });
    expect(signedIn.get("cookie")).toBeNull();
    expect((await back()).get("x-opencomputer-agent-token")).toBeNull();
    expect((await back("oc_session=made.up.one")).get("x-opencomputer-agent-token")).toBeNull();
  });

  it("is not sent without both Tinybird settings", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL) => Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    const env = { ...testEnv(), TINYBIRD_APPEND_TOKEN: "" } as Env;
    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p) } as unknown as ExecutionContext;
    await worker.fetch(new Request(`${ORIGIN}/api/managed-agents/v1/computer/me`), env, ctx);
    await Promise.all(pending);
    expect(fetchMock.mock.calls.filter(([u]) => String(u).startsWith(TB))).toHaveLength(0);
  });

  it("caps rows from callers we don't know, and says how many it dropped", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const anonymous = () => call(new Request(`${ORIGIN}/api/managed-agents/v1/computer/me`));
      expect((await anonymous()).data).toHaveLength(1);
      expect((await anonymous()).data).toHaveLength(0);
      expect((await anonymous()).data).toHaveLength(0);
      // A known organization's, a Slack call that succeeded and a 5xx always go out.
      const keyed = await call(
        new Request(`${ORIGIN}/api/managed-agents/v1/computer/me`, { headers: { "x-api-key": await sessionKey() } }),
      );
      expect(keyed.data).toMatchObject([{ status: 404, auth: "ok" }]);
      const slack = await call(
        new Request(`${ORIGIN}/api/managed-agents/computer/slack/events`, { method: "POST", body: "{}" }),
      );
      expect(slack.data).toMatchObject([{ door: "slack", status: 200 }]);
      const failed = await call(
        new Request(`${ORIGIN}/api/managed-agents/computer/slack/events`, { method: "POST", body: "{}" }),
        () => new Response("down", { status: 502 }),
      );
      expect(failed.data).toHaveLength(1);
      vi.setSystemTime(Date.now() + UNKNOWN_EVERY_MS);
      const next = await anonymous();
      expect(next.data).toMatchObject([{ status: 401, skipped: 2 }]);
    } finally {
      vi.useRealTimers();
    }
  });
});
