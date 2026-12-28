import { afterEach, describe, expect, it, vi } from "vitest";

import {
  handleAgentWebhookInvocation,
  handleManagedAgentChannelConnection,
  hasBYOKPlanAccess,
  proxyManagedAgents,
  publicFailure,
} from "./managed_agents";

function legacyPlanEnv(plan: string) {
  return {
    OPENCOMPUTER_DB: {
      prepare: () => ({
        bind: () => ({
          first: async () => ({ plan, billing_provider: "legacy" }),
        }),
      }),
    } as unknown as D1Database,
  };
}


describe("managed agents proxy", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // The computer API has one door, /api/managed-agents/computer (with its
  // rate limit); the generic mount's /v1 is not a second one.
  it("refuses the computer API on the generic /v1 mount", async () => {
    const fetchSpy = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetchSpy);
    const env = { OC_MANAGED_AGENTS_SECRET: "test-secret", MANAGED_AGENTS_API_URL: "https://managedagents.test", COMPUTER_ENABLED_FOR_ALL: "true" };
    const caller = { orgID: "org_test", userID: "user_test", role: "admin" };
    const second = await proxyManagedAgents(
      new Request("https://mo-oc-dev.com/api/managed-agents/v1/computer/me"),
      env,
      caller,
      "/api/managed-agents",
    );
    expect(second.status).toBe(404);
    expect(fetchSpy).not.toHaveBeenCalled();
    const door = await proxyManagedAgents(
      new Request("https://mo-oc-dev.com/api/managed-agents/computer/me"),
      env,
      caller,
      "/api/managed-agents",
    );
    expect(door.status).toBe(200);
    expect(String(fetchSpy.mock.calls[0][0])).toBe("https://managedagents.test/v1/computer/me");
  });

  it("allows BYOK on the trial through its byo_model_subscriptions flag", async () => {
    const access = async (customer: Record<string, unknown>) => {
      vi.stubGlobal("fetch", vi.fn(async () => Response.json({ id: "org_test", ...customer })));
      const autumnDB = {
        prepare: () => ({
          bind: () => ({ first: async () => ({ plan: "free", billing_provider: "autumn" }) }),
        }),
      } as unknown as D1Database;
      return hasBYOKPlanAccess(
        { OPENCOMPUTER_DB: autumnDB, AUTUMN_SECRET_KEY: "autumn-test", AUTUMN_BASE_URL: "https://autumn.test/v1" },
        "org_test",
      );
    };
    const trial = [{ plan_id: "trial", add_on: false, status: "active" }];
    await expect(
      access({
        subscriptions: trial,
        flags: { byo_model_subscriptions: { feature_id: "byo_model_subscriptions", plan_id: "trial" } },
      }),
    ).resolves.toBe(true);
    await expect(access({ subscriptions: trial, flags: {} })).resolves.toBe(false);
  });

  it("rejects BYOK connection and enablement on the base plan", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const env = {
      OC_MANAGED_AGENTS_SECRET: "test-secret",
      MANAGED_AGENTS_API_URL: "https://managedagents.test",
      ...legacyPlanEnv("base"),
    };

    const connect = await proxyManagedAgents(
      new Request(
        "https://mo-oc-dev.com/api/managed-agents/model-access/connections",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ provider: "openai" }),
        },
      ),
      env,
      { orgID: "org_test", userID: "user_test", role: "admin" },
      "/api/managed-agents",
    );
    expect(connect.status).toBe(403);
    await expect(connect.json()).resolves.toMatchObject({
      error: { code: "model_access_plan_required" },
    });

    const enable = await proxyManagedAgents(
      new Request(
        "https://mo-oc-dev.com/api/managed-agents/projects/prj_test/model-access/bindings/openai/development",
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ enabled: true }),
        },
      ),
      env,
      { orgID: "org_test", userID: "user_test", role: "admin" },
      "/api/managed-agents",
    );
    expect(enable.status).toBe(403);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("forwards a URL-credential delivery with the provider's delivery id and no bearer header", async () => {
    const sentryBody = {
      action: "triggered",
      data: { event: { event_id: "a".repeat(32) } },
      installation: { uuid: "inst" },
    };
    const fetchSpy = vi.fn(
      async (target: URL | RequestInfo, init?: RequestInit) => {
        expect(String(target)).toBe(
          "https://managedagents.test/v1/agent-webhooks/wh_0123456789abcdef0123456789abcdef/ocwh_token-segment_0123456789",
        );
        const headers = new Headers(init?.headers);
        expect(headers.get("authorization")).toBeNull();
        // The sender's own headers reach the backend, which reads whichever
        // one the webhook is configured to use as its identity.
        expect(headers.get("request-id")).toBe("sentry-delivery-1");
        expect(headers.get("sentry-hook-resource")).toBe("event_alert");
        expect(headers.get("sentry-hook-signature")).toBe("abc");
        // Credentials, transport, and edge-trusted headers do not.
        expect(headers.get("cookie")).toBeNull();
        expect(headers.get("x-oc-managed-sig")).toBeNull();
        expect(headers.get("x-api-key")).toBeNull();
        expect(headers.get("x-forwarded-for")).toBeNull();
        expect(headers.get("x-request-id")).not.toBe("spoofed");
        expect(await new Response(init?.body).json()).toEqual(sentryBody);
        return Response.json(
          {
            request: {
              id: "whr_request",
              webhookId: "wh_0123456789abcdef0123456789abcdef",
              projectId: "prj_test",
              environment: "development",
              agentId: "oncall",
              sessionId: "session_pending",
              outcome: "pending",
              attempt: 0,
              createdAt: "2026-09-08T00:00:00.000Z",
              updatedAt: "2026-09-08T00:00:00.000Z",
            },
          },
          { status: 202 },
        );
      },
    );
    vi.stubGlobal("fetch", fetchSpy);

    const response = await handleAgentWebhookInvocation(
      new Request(
        "https://app.opencomputer.dev/api/agent-webhooks/wh_0123456789abcdef0123456789abcdef/ocwh_token-segment_0123456789",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "request-id": "sentry-delivery-1",
            "sentry-hook-resource": "event_alert",
            "sentry-hook-signature": "abc",
            cookie: "session=1",
            "x-oc-managed-sig": "forged",
            "x-api-key": "forged",
            "x-forwarded-for": "1.2.3.4",
            "x-request-id": "spoofed",
          },
          body: JSON.stringify(sentryBody),
        },
      ),
      { MANAGED_AGENTS_API_URL: "https://managedagents.test" },
    );

    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toMatchObject({
      request: { sessionId: "session_pending", outcome: "pending" },
      sessionUrl:
        "https://app.opencomputer.dev/projects/prj_test/sessions/session_pending?agent=oncall&environment=development",
    });
  });

  it("does not consume a channel connection grant on link preview", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    const response = await handleManagedAgentChannelConnection(
      new Request(
        "https://app.opencomputer.dev/api/managed-agents/channel-connections/org_test/0123456789abcdef0123456789abcdef",
      ),
      {
        OC_MANAGED_AGENTS_SECRET: "test-secret",
        MANAGED_AGENTS_API_URL: "https://managedagents.test",
      },
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("content-security-policy")).not.toContain(
      "form-action",
    );
    expect(await response.text()).toContain("Continue");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("does not expose arbitrary private backend routes", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    const response = await proxyManagedAgents(
      new Request(
        "https://app.opencomputer.dev/api/managed-agents/deployment-uploads",
        { method: "POST" },
      ),
      { OC_MANAGED_AGENTS_SECRET: "test-secret" },
      { orgID: "org_test", userID: "user_test" },
      "/api/managed-agents",
    );

    expect(response.status).toBe(404);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  // Review finding 8 (2026-09-15): the detail route used to strip
  // reserved-looking keys from every nested object, so an application result
  // that happened to contain userId, a nested runtimeId or artifact came back
  // intact from the list row and corrupted from the same session's detail.
  it("returns the application result identical from the list row and the detail, with the platform envelope stripped", async () => {
    const result = {
      turnId: "turn-1",
      callId: "call-1",
      reportedAt: "2026-09-15T00:01:00.000Z",
      data: {
        userId: "u-42",
        pr: { url: "https://github.com/acme/web/pull/12", runtimeId: "r-9" },
        artifact: "build-12",
        checks: [{ name: "lint", userId: "x" }],
      },
    };
    const row = {
      id: "session-1",
      projectId: "prj_test",
      agentId: "worker",
      deploymentId: "worker:digest",
      environment: "development",
      source: "api",
      status: "idle",
      labels: { user_id: "u-42", topic: "t" },
      createdAt: "2026-09-15T00:00:00.000Z",
      updatedAt: "2026-09-15T00:01:00.000Z",
      revision: 3,
      activity: { activeTurnId: null, queued: 0, lastSettledTurn: null },
      result,
      accountId: "org_test",
      userId: "user_private",
      runtimeId: "internal-runtime",
    };
    const snapshot = {
      id: "session-1",
      accountId: "org_test",
      userId: "user_private",
      agentId: "worker",
      deploymentId: "worker:digest",
      projectId: "prj_test",
      executionMode: "workerd",
      source: "api",
      status: "idle",
      labels: { user_id: "u-42", topic: "t" },
      revision: 3,
      result,
      runtimeId: "internal-runtime",
      runtimeEpoch: 4,
      runtimeToken: "internal-runtime-token",
      microvmId: "internal-vm",
      microvmState: "suspended",
      creation: { agent: "worker@development" },
      createdAt: "2026-09-15T00:00:00.000Z",
      updatedAt: "2026-09-15T00:01:00.000Z",
      environment: "development",
      turns: [
        {
          id: "turn-1",
          input: "Fix the login page",
          mode: "queue",
          status: "completed",
          payload: { userId: "u-42", repo: "acme/web" },
          createdAt: "2026-09-15T00:00:00.000Z",
          updatedAt: "2026-09-15T00:01:00.000Z",
        },
      ],
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: URL | string) =>
        String(input).endsWith("/v1/sessions")
          ? Response.json({ sessions: [row], nextCursor: null })
          : Response.json(snapshot),
      ),
    );
    const env = {
      OC_MANAGED_AGENTS_SECRET: "test-secret",
      MANAGED_AGENTS_API_URL: "https://managedagents.test",
    };
    const caller = { orgID: "org_test", userID: "user_test" };

    const list = await proxyManagedAgents(
      new Request("https://app.opencomputer.dev/api/managed-agents/sessions"),
      env,
      caller,
      "/api/managed-agents",
    );
    const detail = await proxyManagedAgents(
      new Request(
        "https://app.opencomputer.dev/api/managed-agents/sessions/session-1",
      ),
      env,
      caller,
      "/api/managed-agents",
    );
    expect(list.status).toBe(200);
    expect(detail.status).toBe(200);
    const listBody = (await list.json()) as {
      sessions: Array<Record<string, unknown>>;
    };
    const detailBody = (await detail.json()) as Record<string, unknown>;

    // Application data is opaque: the same value from both routes.
    expect(listBody.sessions[0].result).toEqual(result);
    expect(detailBody.result).toEqual(result);
    expect(detailBody.result).toEqual(listBody.sessions[0].result);
    // The creation intent is admission metadata the platform compares on a
    // replay; it is not part of the documented session.
    expect(detailBody).not.toHaveProperty("creation");
    expect(detailBody.labels).toEqual({ user_id: "u-42", topic: "t" });
    expect(
      (detailBody.turns as Array<Record<string, unknown>>)[0].payload,
    ).toEqual({
      userId: "u-42",
      repo: "acme/web",
    });
    // The platform envelope is gone from the top level, and the fields the
    // dashboard and CLI read are still there.
    expect(detailBody).not.toHaveProperty("accountId");
    expect(detailBody).not.toHaveProperty("userId");
    expect(detailBody).not.toHaveProperty("runtimeId");
    expect(detailBody).not.toHaveProperty("runtimeEpoch");
    expect(detailBody).not.toHaveProperty("runtimeToken");
    expect(detailBody).not.toHaveProperty("microvmId");
    expect(detailBody.executionMode).toBe("workerd");
    expect(detailBody.microvmState).toBe("suspended");
    expect(JSON.stringify(detailBody)).not.toMatch(
      /org_test|user_private|internal-runtime|internal-vm|runtimeEpoch/,
    );
  });

  it("keeps application JSON inside tool outputs on public events", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          events: [
            {
              id: "event-2",
              seq: 2,
              timestamp: "2026-09-15T00:00:01.000Z",
              sessionId: "session-1",
              turnId: "turn-1",
              type: "tool.completed",
              data: {
                tool: "report",
                callId: "call-1",
                title: "report",
                output: {
                  userId: "u-42",
                  pr: { runtimeId: "r-9" },
                  artifact: "build-12",
                },
                result: true,
                runtimeId: "internal-runtime",
              },
            },
          ],
        }),
      ),
    );
    const response = await proxyManagedAgents(
      new Request(
        "https://app.opencomputer.dev/api/managed-agents/sessions/session-1/events?after=0",
      ),
      {
        OC_MANAGED_AGENTS_SECRET: "test-secret",
        MANAGED_AGENTS_API_URL: "https://managedagents.test",
      },
      { orgID: "org_test", userID: "user_test" },
      "/api/managed-agents",
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      events: [
        expect.objectContaining({
          type: "tool.completed",
          data: {
            tool: "report",
            callId: "call-1",
            title: "report",
            output: {
              userId: "u-42",
              pr: { runtimeId: "r-9" },
              artifact: "build-12",
            },
            result: true,
          },
        }),
      ],
    });
  });

  it("removes backend artifact and runtime fields from successful responses", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json(
          {
            session: {
              id: "session_test",
              executionMode: "workerd",
              status: "connecting",
              createdAt: "2026-07-30T00:00:00.000Z",
              accountId: "org_test",
              microvmId: "internal-vm",
            },
            runtimeToken: "internal-runtime-token",
            deployment: {
              id: "agent:digest",
              agentId: "research-assistant",
              alias: "production",
              channels: [],
              connections: [],
              createdAt: "2026-07-30T00:00:00.000Z",
              artifact: { bucket: "private-bucket" },
              imageArn: "arn:aws:private",
              imageVersion: "7",
            },
          },
          { status: 201 },
        ),
      ),
    );

    const response = await proxyManagedAgents(
      new Request("https://app.opencomputer.dev/api/managed-agents/sessions", {
        method: "POST",
        body: JSON.stringify({ agentId: "research-assistant" }),
        headers: { "content-type": "application/json" },
      }),
      { OC_MANAGED_AGENTS_SECRET: "test-secret" },
      { orgID: "org_test", userID: "user_test" },
      "/api/managed-agents",
    );
    const serialized = JSON.stringify(await response.json());

    expect(response.status).toBe(201);
    expect(serialized).toContain("research-assistant");
    expect(serialized).toContain('"executionMode":"workerd"');
    expect(serialized).not.toMatch(
      /runtimeToken|microvm|artifact|bucket|imageArn|arn:aws/i,
    );
  });

  // Project memory (docs/agents/document-memory.mdx). The fake backend below
  // answers with the documented bodies and headers; the edge must hand them
  // to the caller unchanged, including the conditional-request headers.
  const memoryEnv = {
    OC_MANAGED_AGENTS_SECRET: "test-secret",
    MANAGED_AGENTS_API_URL: "https://managedagents.test",
  };
  const memoryCaller = { orgID: "org_test", userID: "user_test" };
  const workshopDocument = {
    id: "workshop",
    title: "Workshop requirements",
    text: "Exercises must run on Node.js 22.",
    summary: "Workshop runtime requirements.",
    agentWrites: "enabled",
    revision: "rev-7",
    bytes: 33,
    maxBytes: 8192,
    updatedAt: "2026-09-10T12:00:00.000Z",
    writer: { kind: "agent", sessionId: "ses_1", accountId: "acc_private" },
    accountId: "acc_private",
  };

  it("forwards memory conditional headers and returns the documented status codes", async () => {
    const fetchSpy = vi.fn(
      async (_target: RequestInfo | URL, init?: RequestInit) => {
        const method = init?.method ?? "GET";
        const headers = new Headers(init?.headers);
        if (method === "PUT" && headers.get("if-none-match") === "*") {
          expect(headers.get("if-match")).toBeNull();
          expect(await new Response(init?.body).json()).toEqual({
            title: "Workshop requirements",
            text: "Exercises must run on Node.js 22.",
          });
          return Response.json(workshopDocument, {
            status: 201,
            headers: { etag: '"rev-7"' },
          });
        }
        if (method === "PATCH") {
          expect(headers.get("if-match")).toBe('"rev-7"');
          return Response.json(
            { ...workshopDocument, agentWrites: "disabled", revision: "rev-8" },
            { headers: { etag: '"rev-8"' } },
          );
        }
        if (method === "DELETE") {
          expect(headers.get("if-match")).toBe('"rev-8"');
          return new Response(null, { status: 204 });
        }
        throw new Error(`unexpected ${method}`);
      },
    );
    vi.stubGlobal("fetch", fetchSpy);
    const path =
      "https://app.opencomputer.dev/api/managed-agents/projects/prj_1/memory/requirements/documents/workshop?environment=development";

    const created = await proxyManagedAgents(
      new Request(path, {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          "if-none-match": "*",
        },
        body: JSON.stringify({
          title: "Workshop requirements",
          text: "Exercises must run on Node.js 22.",
        }),
      }),
      memoryEnv,
      memoryCaller,
      "/api/managed-agents",
    );
    expect(created.status).toBe(201);
    expect(created.headers.get("etag")).toBe('"rev-7"');

    const patched = await proxyManagedAgents(
      new Request(path, {
        method: "PATCH",
        headers: { "content-type": "application/json", "if-match": '"rev-7"' },
        body: JSON.stringify({ agentWrites: "disabled" }),
      }),
      memoryEnv,
      memoryCaller,
      "/api/managed-agents",
    );
    expect(patched.status).toBe(200);
    expect(patched.headers.get("etag")).toBe('"rev-8"');
    expect(await patched.json()).toMatchObject({
      agentWrites: "disabled",
      revision: "rev-8",
    });

    const deleted = await proxyManagedAgents(
      new Request(path, {
        method: "DELETE",
        headers: { "if-match": '"rev-8"' },
      }),
      memoryEnv,
      memoryCaller,
      "/api/managed-agents",
    );
    expect(deleted.status).toBe(204);
    expect(await deleted.text()).toBe("");
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  it("relays the session WebSocket with the same public event redaction", async () => {
    class FakeSocket extends EventTarget {
      peer!: FakeSocket;
      sent: string[] = [];
      closed: { code?: number; reason?: string } | null = null;
      accept() {}
      send(data: string) {
        this.sent.push(data);
      }
      close(code?: number, reason?: string) {
        if (this.closed) return;
        this.closed = { code, reason };
        this.peer.dispatchEvent(
          Object.assign(new Event("close"), { code, reason }),
        );
      }
      receive(data: string) {
        this.dispatchEvent(Object.assign(new Event("message"), { data }));
      }
    }
    const pairs: FakeSocket[][] = [];
    vi.stubGlobal(
      "WebSocketPair",
      class {
        0: FakeSocket;
        1: FakeSocket;
        constructor() {
          const a = new FakeSocket();
          const b = new FakeSocket();
          a.peer = b;
          b.peer = a;
          this[0] = a;
          this[1] = b;
          pairs.push([a, b]);
        }
      },
    );

    const upstream = new FakeSocket();
    upstream.peer = new FakeSocket();
    upstream.peer.peer = upstream;
    const fetchMock = vi.fn(
      async (_input: URL | RequestInfo, _init?: RequestInit) =>
        ({ status: 101, webSocket: upstream }) as unknown as Response,
    );
    vi.stubGlobal("fetch", fetchMock);
    // Node's Response rejects status 101; workerd accepts it for upgrades.
    const NativeResponse = Response;
    vi.stubGlobal(
      "Response",
      class extends NativeResponse {
        constructor(body: BodyInit | null, init?: ResponseInit) {
          if (init?.status === 101) {
            super(null, { ...init, status: 200 });
            Object.defineProperty(this, "status", { value: 101 });
          } else {
            super(body, init);
          }
        }
      },
    );

    const response = await proxyManagedAgents(
      new Request(
        "https://app.opencomputer.dev/api/managed-agents/sessions/session-1/connect?cursor=4",
        { headers: { upgrade: "websocket" } },
      ),
      memoryEnv,
      memoryCaller,
      "/api/managed-agents",
    );

    expect(response.status).toBe(101);
    const target = new URL(String(fetchMock.mock.calls[0]?.[0]));
    expect(target.pathname).toBe("/v1/sessions/session-1/connect");
    expect(target.searchParams.get("role")).toBe("client");
    expect(target.searchParams.get("cursor")).toBe("4");
    const [, server] = pairs[0];

    upstream.receive(
      JSON.stringify({ type: "ready", sessionId: "session-1", cursor: 4 }),
    );
    upstream.receive("not json");
    upstream.receive(
      JSON.stringify({
        type: "event",
        event: {
          id: "event_1",
          seq: 5,
          type: "turn.failed",
          data: {
            message: "The agent runtime stopped reporting on this turn and its lease expired",
            reason: "runtime_lost",
            runtimeToken: "never-return-this",
          },
        },
      }),
    );
    upstream.receive(
      JSON.stringify({ type: "error", code: "boom", message: "stack trace" }),
    );

    expect(server.sent.map((frame) => JSON.parse(frame))).toEqual([
      { type: "ready", sessionId: "session-1", cursor: 4 },
      {
        type: "event",
        event: {
          id: "event_1",
          seq: 5,
          type: "turn.failed",
          data: {
            code: "runtime_lost",
            message:
              "The agent runtime stopped responding and the turn was abandoned.",
          },
        },
      },
      {
        type: "error",
        code: "boom",
        message: "The session stream reported an error.",
      },
    ]);
    expect(server.sent.join("")).not.toContain("never-return-this");
    expect(server.sent.join("")).not.toContain("stack trace");

    server.receive(JSON.stringify({ type: "ping" }));
    expect(upstream.sent).toEqual([JSON.stringify({ type: "ping" })]);

    upstream.peer.close(1006, "");
    expect(server.closed).toEqual({ code: 1000, reason: "" });
    expect(upstream.closed).toEqual({ code: 1000, reason: "" });
  });

  // Review reproductions: text the label-and-length redaction used to let
  // through. None of it is public now, because no runtime text is.
  it("never publishes unclassified runtime error text", () => {
    const leaks = [
      'provider rejected {"api_key":"a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6"} for org 42',
      "fetch failed: Authorization: Basic dXNlcjpwYXNz was refused",
      "connect to db: password=hunter2 host=10.0.0.5",
      [
        "ENOENT: no such file or directory, open '/Users/dev/app/.opencomputer/agent.js'",
        "    at Object.openSync (node:fs:581:3)",
      ].join("\n"),
      "fetch to http://127.0.0.1:4096/session/ses_1/message?token=abc failed",
      "The turn exceeded its budget. ".repeat(40),
    ];
    expect(publicFailure({ message: leaks[3] })).toEqual({
      code: "agent_failed",
      message: "The agent could not complete this request.",
    });
    for (const message of leaks) {
      const failure = publicFailure({ message });
      // Whatever the classification, nothing but a fixed sentence goes out.
      expect(Object.keys(failure).sort()).toEqual(["code", "message"]);
      expect(failure.message).toMatch(/^[A-Z][a-z' ]+\.$/);
      const serialized = JSON.stringify(failure);
      expect(serialized).not.toContain("a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6");
      expect(serialized).not.toContain("dXNlcjpwYXNz");
      expect(serialized).not.toContain("hunter2");
      expect(serialized).not.toContain("/Users/dev");
      expect(serialized).not.toContain("127.0.0.1");
    }
    // Parameters are the only runtime-derived text, and they are validated:
    // a credential in a model or tool position is dropped.
    expect(
      publicFailure({
        message:
          "Tool module exported an unregistered tool: sk-ant-api03-0123456789abcdefghijklmnop",
      }),
    ).toEqual({ code: "tool_failed", message: "A tool failed." });
  });
});

describe("organization computer (work 052)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const env = {
    MANAGED_AGENTS_API_URL: "https://managedagents.test",
    OC_MANAGED_AGENTS_SECRET: "test-secret",
    COMPUTER_ENABLED_ORGS: "org_other, org_test",
  };
  const caller = { orgID: "org_test", userID: "user_test", role: "admin" };
  const dashboard = "/api/dashboard/managed-agents";

  it("hides the computer from organizations outside the rollout", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const response = await proxyManagedAgents(
      new Request(`https://app.opencomputer.dev${dashboard}/computer`),
      { ...env, COMPUTER_ENABLED_ORGS: "org_other" },
      caller,
      dashboard,
    );
    expect(response.status).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  const computerStatus = {
    computer: {
      state: "ready",
      connected: true,
      vcpus: 2,
      memoryGiB: 8,
      diskGiB: 128,
      lastError: null,
      createdAt: "2026-10-11T10:00:00.000Z",
      updatedAt: "2026-10-11T10:05:00.000Z",
    },
    slack: { installed: true, teamId: "T123", teamName: "Acme", botUserId: "UBOT" },
    github: {
      connected: true,
      installations: [{ id: "42", accountLogin: "acme" }],
    },
    plan: "free",
  };

  async function call(
    method: string,
    path: string,
    upstream: Response,
    prefix = dashboard,
  ) {
    const fetchMock = vi.fn().mockResolvedValue(upstream);
    vi.stubGlobal("fetch", fetchMock);
    const response = await proxyManagedAgents(
      new Request(`https://app.opencomputer.dev${prefix}${path}`, { method }),
      env,
      caller,
      prefix,
    );
    return { response, fetchMock };
  }

  // Choose your agent (work 081).

  // One-command connect (work 082).

  it("lets an API key (the CLI) reach the model keys; the rest of the computer is the API's", async () => {
    const api = "/api/managed-agents";
    const keys = await call(
      "GET",
      "/computer/model-key",
      Response.json({ keys: { anthropic: { set: false }, openai: { set: false } } }),
      api,
    );
    expect(keys.response.status).toBe(200);
    const write = await call(
      "PUT",
      "/computer/model-key/openai",
      Response.json({ key: { set: true, last4: "4H2K", setAt: "2026-12-06T10:00:00.000Z" } }),
      api,
    );
    expect(write.response.status).toBe(200);
    // Not the dashboard's status: the API surface, whose route table (managed-agents) has no such row.
    const status = await call("GET", "/computer", Response.json({ error: { code: "not_found" } }, { status: 404 }), api);
    expect(status.response.status).toBe(404);
    const headers = new Headers((status.fetchMock.mock.calls[0][1] as RequestInit).headers);
    expect(headers.get("x-opencomputer-surface")).toBe("api");
  });

  it("never lets the computer's own key write a model key", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const response = await proxyManagedAgents(
      new Request("https://app.opencomputer.dev/api/managed-agents/computer/model-key/openai", { method: "PUT" }),
      env,
      { ...caller, principal: "computer" },
      "/api/managed-agents",
    );
    expect(response.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });


  it("lets an API key (the CLI) reach the fallbacks, but never the computer's own key a write", async () => {
    const list = await call(
      "GET",
      "/computer/model-fallbacks",
      Response.json({ fallbacks: { anthropic: [], openai: [] } }),
      "/api/managed-agents",
    );
    expect(list.response.status).toBe(200);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const response = await proxyManagedAgents(
      new Request("https://app.opencomputer.dev/api/managed-agents/computer/model-fallbacks/anthropic", { method: "POST" }),
      env,
      { ...caller, principal: "computer" },
      "/api/managed-agents",
    );
    expect(response.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
