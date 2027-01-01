import { afterEach, describe, expect, it, vi } from "vitest";
import { agentRuntimeUsageInternal, type AutumnEnv } from "./autumn_webhook";

async function hmacHex(secret: string, data: string) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
  return [...new Uint8Array(sig)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

// D1 holding one org with the given billing provider, or no org.
function orgDb(provider: string | null): D1Database {
  const first = async () => (provider ? { billing_provider: provider } : null);
  return {
    prepare: (sql: string) => {
      if (!sql.startsWith("SELECT billing_provider")) throw new Error(`unexpected SQL: ${sql}`);
      return { bind: () => ({ first }) };
    },
  } as unknown as D1Database;
}

function env(overrides: Partial<AutumnEnv> = {}): AutumnEnv {
  return {
    AUTUMN_SECRET_KEY: "autumn-secret",
    AUTUMN_BASE_URL: "https://autumn.test/v1",
    AUTUMN_WEBHOOK_SECRET: "whsec_test",
    EVENT_SECRET: "event-secret",
    AGENT_RUNTIME_USAGE_HMAC_SECRET: "agent-runtime-secret",
    OPENCOMPUTER_DB: orgDb("autumn"),
    ...overrides,
  };
}

async function post(fields: Record<string, unknown>, envOverrides: Partial<AutumnEnv> = {}) {
  const body = JSON.stringify({
    org_id: "org_1",
    deployment_id: "dep_1",
    agent_id: "agent_1",
    session_id: "session_1",
    microvm_id: "vm_1",
    resource_tier: "2gb_1vcpu",
    quantity_seconds: 60,
    close_reason: "suspended",
    idempotency_key: "lease_1:final",
    ...fields,
  });
  const ts = String(Math.floor(Date.now() / 1000));
  const path = "/internal/agent-runtime-usage";
  const sig = await hmacHex("agent-runtime-secret", `${ts}.${path}.${body}`);
  return agentRuntimeUsageInternal(
    new Request(`https://api.test${path}`, {
      method: "POST",
      headers: { "X-Timestamp": ts, "X-Signature": sig },
      body,
    }),
    env(envOverrides),
  );
}

describe("managed-agent runtime usage billing", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each(["pro", "max"])("does not submit paid %s runtime to Autumn for overage", async (plan_id) => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({
      id: "org_1",
      subscriptions: [{ plan_id, status: "active" }],
      balances: { work_minutes: { remaining: 0 }, credits: { remaining: 10 } },
    }));

    const response = await post({ deployment_id: "computer", close_reason: "idle" });
    expect(await response.json()).toMatchObject({ ok: true, billed: false });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("bills trial turns in work minutes", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        Response.json({ id: "org_1", subscriptions: [{ plan_id: "trial" }], balances: { work_minutes: { remaining: 600 }, credits: { remaining: 10 } } }),
      )
      .mockResolvedValueOnce(Response.json({ balance: { remaining: 595.5 } }));

    const response = await post({ quantity_seconds: 270, close_reason: "idle", idempotency_key: "crt_1:3" });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ feature_id: "work_minutes", remaining: 595.5 });
    expect(fetchMock).toHaveBeenLastCalledWith(
      "https://autumn.test/v1/track",
      expect.objectContaining({
        body: JSON.stringify({
          customer_id: "org_1",
          feature_id: "work_minutes",
          value: 4.5,
          idempotency_key: "crt_1:3",
        }),
      }),
    );
  });

  it("acknowledges a turn on a credit plan without billing it", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ id: "org_1", balances: { credits: { remaining: 10 } } }));

    const response = await post({ close_reason: "turn_settled", idempotency_key: "turn_1:turn" });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, billed: false });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("acknowledges a microVM lease on a work-minute plan without billing it", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ id: "org_1", balances: { work_minutes: { remaining: 600 } } }));

    const response = await post({ close_reason: "session_ended" });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, billed: false });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  const noCustomer = async () => Response.json({ code: "customer_not_found" }, { status: 404 });

  // Both measures of a session: the lease and the turn. Each must leave a record.
  it.each(["idle", "turn_settled"])(
    "acknowledges a %s segment of a legacy org that has no Autumn customer, and records all of it",
    async (closeReason) => {
      const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(noCustomer);
      const log = vi.spyOn(console, "log").mockImplementation(() => {});

      const response = await post(
        {
          close_reason: closeReason,
          segment_started_at: "2026-12-27T10:00:00.000Z",
          segment_ended_at: "2026-12-27T10:01:00.000Z",
        },
        { OPENCOMPUTER_DB: orgDb("legacy") },
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ ok: true, billed: false });
      expect(fetchMock).toHaveBeenCalledTimes(1); // the customer read; nothing is tracked
      expect(log).toHaveBeenCalledTimes(1);
      expect(JSON.parse(log.mock.calls[0][0])).toEqual({
        event: "agent_runtime_usage_unbilled",
        account_id: "org_1",
        billing_provider: "legacy",
        session_id: "session_1",
        deployment_id: "dep_1",
        agent_id: "agent_1",
        microvm_id: "vm_1",
        resource_tier: "2gb_1vcpu",
        quantity_seconds: 60,
        segment_started_at: "2026-12-27T10:00:00.000Z",
        segment_ended_at: "2026-12-27T10:01:00.000Z",
        close_reason: closeReason,
        idempotency_key: "lease_1:final",
      });
    },
  );

  it("bills an org that has an Autumn customer even when D1 says legacy", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ id: "org_1", balances: { credits: { remaining: 10 } } }))
      .mockResolvedValueOnce(Response.json({ balance: { remaining: 9 } }));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    const response = await post({ close_reason: "idle" }, { OPENCOMPUTER_DB: orgDb("legacy") });

    expect(await response.json()).toMatchObject({ ok: true, billed: true });
    expect(fetchMock).toHaveBeenLastCalledWith("https://autumn.test/v1/track", expect.anything());
    expect(log).not.toHaveBeenCalled();
  });

  it.each([
    ["an Autumn org whose customer is missing", "autumn", "idle"],
    ["a turn of an Autumn org whose customer is missing", "autumn", "turn_settled"],
    ["an org with a provider this code does not know", "stripe", "idle"],
    ["an org D1 does not know", null, "idle"],
  ])("asks blue to retry for %s", async (_, provider, closeReason) => {
    vi.spyOn(globalThis, "fetch").mockImplementation(noCustomer);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    const response = await post({ close_reason: closeReason }, { OPENCOMPUTER_DB: orgDb(provider) });

    expect(response.status).toBe(502);
    expect(log).not.toHaveBeenCalled();
  });

  it("asks blue to retry when the provider cannot be read", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(noCustomer);
    const failing = {
      prepare: () => ({ bind: () => ({ first: async () => Promise.reject(new Error("D1 down")) }) }),
    } as unknown as D1Database;

    const response = await post({}, { OPENCOMPUTER_DB: failing });

    expect(response.status).toBe(502);
  });

  it("asks blue to retry for a legacy org when Autumn cannot be read", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("down", { status: 503 }));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    const response = await post({}, { OPENCOMPUTER_DB: orgDb("legacy") });

    expect(response.status).toBe(502);
    expect(log).not.toHaveBeenCalled();
  });

  it("asks blue to retry when Autumn cannot be read", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("down", { status: 503 }));

    const response = await post({});

    expect(response.status).toBe(502);
  });

  it("bills an org on a credit plan in agent runtime, with the segment's idempotency key", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ id: "org_1", balances: { credits: { remaining: 10 } } }))
      .mockResolvedValueOnce(Response.json({ balance: { remaining: 9.7 } }));
    const body = JSON.stringify({
      org_id: "org_1",
      deployment_id: "dep_1",
      agent_id: "agent_1",
      session_id: "session_1",
      microvm_id: "vm_1",
      resource_tier: "2gb_1vcpu",
      quantity_seconds: 60,
      idempotency_key: "lease_1:final",
    });
    const ts = String(Math.floor(Date.now() / 1000));
    const path = "/internal/agent-runtime-usage";
    const sig = await hmacHex("agent-runtime-secret", `${ts}.${path}.${body}`);

    const response = await agentRuntimeUsageInternal(
      new Request(`https://api.test${path}`, {
        method: "POST",
        headers: { "X-Timestamp": ts, "X-Signature": sig },
        body,
      }),
      env(),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true,
      billed: true,
      org_id: "org_1",
      session_id: "session_1",
      feature_id: "agent_runtime_2gb_1vcpu",
      remaining: 9.7,
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "https://autumn.test/v1/track",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          "Idempotency-Key": "lease_1:final",
        }),
        body: JSON.stringify({
          customer_id: "org_1",
          feature_id: "agent_runtime_2gb_1vcpu",
          value: 60,
          idempotency_key: "lease_1:final",
        }),
      }),
    );
  });
});
