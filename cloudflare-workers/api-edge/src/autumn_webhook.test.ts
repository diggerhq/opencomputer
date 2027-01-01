import { afterEach, describe, expect, it, vi } from "vitest";
import {
  autumnWebhook,
  autumnSetAutoTopup,
  autumnRevertUsagePlan,
  autumnUsagePlanPurchase,
  billingWarning,
  haltReason,
  syncAutumnToD1,
  type AutumnApiEnv,
  type AutumnEnv,
} from "./autumn_webhook";

const env: AutumnApiEnv = {
  AUTUMN_SECRET_KEY: "autumn-secret",
  AUTUMN_BASE_URL: "https://autumn.test/v1",
};

describe("Autumn auto top-up", () => {
  afterEach(() => vi.restoreAllMocks());

  it("converts the dollar budget to an exact monthly purchase limit", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({}));

    await autumnSetAutoTopup(env, "org_1", {
      enabled: true,
      threshold: 10,
      quantity: 25,
      budget: 100,
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "https://autumn.test/v1/customers/org_1",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          billing_controls: {
            auto_topups: [
              {
                feature_id: "credits",
                enabled: true,
                threshold: 10,
                quantity: 25,
                purchase_limit: {
                  interval: "month",
                  interval_count: 1,
                  limit: 4,
                },
              },
            ],
          },
        }),
      }),
    );
  });
});

describe("Autumn shared-credit plan purchases", () => {
  afterEach(() => vi.restoreAllMocks());

  it("does not carry the trial's credit into a paid plan", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({
        id: "org_1",
        subscriptions: [{ plan_id: "trial", add_on: false, status: "active" }],
        purchases: [],
      }))
      .mockResolvedValueOnce(Response.json({ payment_url: null }));

    await autumnUsagePlanPurchase(env, {
      customerId: "org_1",
      planId: "pro",
      successUrl: "https://example.test/billing?usage-plan=pro",
    });

    const body = JSON.parse(String(fetchMock.mock.lastCall?.[1]?.body));
    expect(body.carry_over_balances).toBeUndefined();
  });
});

describe("autumnRevertUsagePlan", () => {
  afterEach(() => vi.restoreAllMocks());
  const env = { AUTUMN_SECRET_KEY: "am_sk_test", AUTUMN_BASE_URL: "https://autumn.test/v1" };

  // billing.attach of the plan the customer is on fails with
  // plan_already_attached (sandbox, 2026-12-12); billing.update with the
  // catalog customize, nothing prorated, is the revert Autumn accepts.
  it("updates the plan to its catalog price and minutes, unprorated", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({ payment_url: null }));
    await autumnRevertUsagePlan(env, { customerId: "org_1", planId: "max" });
    expect(fetchMock).toHaveBeenCalledWith(
      "https://autumn.test/v1/billing.update",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ Authorization: "Bearer am_sk_test", "x-api-version": "2.3.0" }),
      }),
    );
    expect(JSON.parse(String(fetchMock.mock.lastCall?.[1]?.body))).toEqual({
      customer_id: "org_1",
      plan_id: "max",
      proration_behavior: "none",
      customize: {
        price: { amount: 200, interval: "month" },
        items: [
          { feature_id: "work_minutes", included: 25_000, reset: { interval: "month" } },
          { feature_id: "byo_model_subscriptions" },
        ],
      },
    });
  });
});

describe("billing funnel events from Autumn", () => {
  afterEach(() => vi.restoreAllMocks());

  function fakeDb(usagePlan: string, pastDueAt: number | null = null) {
    const org: Record<string, unknown> = {
      is_halted: 0,
      usage_plan: usagePlan,
      payment_past_due_at: pastDueAt,
    };
    const deliveries = new Set<string>();
    const db = {
      org,
      prepare(sql: string) {
        return {
          bind(...args: unknown[]) {
            return {
              first: async () => ({ ...org }),
              run: async () => {
                if (sql.includes("INSERT OR IGNORE INTO autumn_webhook_deliveries")) {
                  if (deliveries.has(args[0] as string)) return { meta: { changes: 0 } };
                  deliveries.add(args[0] as string);
                } else if (sql.includes("SET payment_past_due_at")) {
                  org.payment_past_due_at = args[0] ? (org.payment_past_due_at ?? args[1]) : null;
                } else if (sql.includes("AND usage_plan = ?3")) {
                  if (org.usage_plan !== args[2]) return { meta: { changes: 0 } };
                  org.usage_plan = args[0];
                  if (args[0] === "base") org.payment_past_due_at = null;
                } else if (sql.includes("SET is_halted")) {
                  org.is_halted = args[0];
                  org.halted_at = args[1];
                  org.usage_plan = args[2];
                  org.halt_reason = args[5];
                  org.billing_warning = args[6];
                }
                return { meta: { changes: 1 } };
              },
            };
          },
        };
      },
    };
    return db as typeof db & D1Database;
  }

  function mockAutumn(subscriptions: Array<{ plan_id: string }>, credits = 10, minutes?: number) {
    const posted: Array<Record<string, unknown>> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (String(input).startsWith("https://autumn.test/v1/customers/")) {
        return Response.json({
          id: "org_1",
          subscriptions: subscriptions.map((s) => ({ ...s, add_on: false, status: "active" })),
          balances: {
            credits: { remaining: credits },
            ...(minutes === undefined ? {} : { work_minutes: { remaining: minutes } }),
          },
        });
      }
      posted.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: 200 });
    });
    return posted;
  }

  it("lifts a signup's no_plan halt once Max is paid, and halts a plan that ended (169)", async () => {
    // Signup writes the no_plan halt; Autumn shows the customer with no plan.
    mockAutumn([], 0);
    const db = fakeDb("base");
    Object.assign(db.org, { is_halted: 1, halted_at: 1_700_000_000, halt_reason: "no_plan" });
    const syncEnv = { ...env, OPENCOMPUTER_DB: db };
    expect((await syncAutumnToD1(syncEnv, "org_1"))?.haltReason).toBe("no_plan");
    expect(db.org).toMatchObject({ is_halted: 1, halted_at: 1_700_000_000, halt_reason: "no_plan" });

    vi.restoreAllMocks();
    mockAutumn([{ plan_id: "max" }], 0, 25_000);
    await syncAutumnToD1(syncEnv, "org_1");
    expect(db.org).toMatchObject({ is_halted: 0, halted_at: null, halt_reason: null, usage_plan: "max" });

    // Cancelled: nothing replaces Max when it ends, so the org is back on the wall.
    vi.restoreAllMocks();
    mockAutumn([], 0, 0);
    await syncAutumnToD1(syncEnv, "org_1");
    expect(db.org).toMatchObject({ is_halted: 1, halt_reason: "no_plan", usage_plan: "base" });
  });

  async function svixPost(webhookEnv: AutumnEnv, svixID: string, payload: unknown) {
    const body = JSON.stringify(payload);
    const ts = String(Math.floor(Date.now() / 1000));
    const secret = btoa("webhook-key");
    const key = await crypto.subtle.importKey(
      "raw",
      Uint8Array.from(atob(secret), (c) => c.charCodeAt(0)),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${svixID}.${ts}.${body}`)));
    const sig = btoa(String.fromCharCode(...mac));
    return autumnWebhook(
      new Request("https://api.test/webhooks/autumn", {
        method: "POST",
        headers: { "svix-id": svixID, "svix-timestamp": ts, "svix-signature": `v1,${sig}` },
        body,
      }),
      { ...webhookEnv, AUTUMN_WEBHOOK_SECRET: `whsec_${secret}` },
    );
  }

  it("marks the org past due and sends a redelivered webhook's events once", async () => {
    const posted = mockAutumn([{ plan_id: "pro" }]);
    const db = fakeDb("pro");
    const webhookEnv = {
      ...env,
      OPENCOMPUTER_DB: db,
      POSTHOG_PROJECT_TOKEN: "phc_test",
      EVENT_SECRET: "event-secret",
      CF_ADMIN_SECRET: "admin-secret",
      AUTUMN_WEBHOOK_SECRET: "",
    } as unknown as AutumnEnv;
    const payload = {
      type: "billing.updated",
      data: {
        customer_id: "org_1",
        plan_changes: [
          { action: "updated", subscription: { plan_id: "pro", past_due: true }, previous_attributes: { past_due: false } },
        ],
      },
    };

    expect((await svixPost(webhookEnv, "msg_1", payload)).status).toBe(200);
    expect((await svixPost(webhookEnv, "msg_1", payload)).status).toBe(200);

    expect(db.org.payment_past_due_at).not.toBeNull();
    expect(posted.map((p) => p.event)).toEqual(["billing.payment_failed"]);
  });
});

describe("halt rules", () => {
  const now = 1_800_000_000;
  const day = 86_400;
  const customer = (
    plans: string[],
    balances: { minutes?: number; credits?: number },
  ): Parameters<typeof haltReason>[0] => ({
    id: "org_1",
    subscriptions: plans.map((plan_id) => ({ plan_id, add_on: false, status: "active" })),
    balances: {
      ...(balances.minutes === undefined ? {} : { work_minutes: { remaining: balances.minutes } }),
      credits: { remaining: balances.credits ?? 0 },
    },
  });
  const fresh = { trialStartedAt: now - day, paymentPastDueAt: null };

  it("ends the trial when its days, minutes or token credit run out", () => {
    expect(haltReason(customer(["trial"], { minutes: 100, credits: 5 }), fresh, now)).toBeNull();
    expect(
      haltReason(customer(["trial"], { minutes: 100, credits: 5 }), { ...fresh, trialStartedAt: now - 7 * day }, now),
    ).toBe("trial_days");
    expect(haltReason(customer(["trial"], { minutes: 0, credits: 5 }), fresh, now)).toBe("trial_minutes");
    expect(haltReason(customer(["trial"], { minutes: 100, credits: 0 }), fresh, now)).toBe("trial_tokens");
  });

  it.each(["pro", "max"])("includes runtime on %s even with no minutes or credits left", (plan) => {
    for (const credits of [0, 10]) {
      const paid = customer([plan], { minutes: 0, credits });
      expect(haltReason(paid, fresh, now)).toBeNull();
      expect(billingWarning(paid, fresh, now)).toBeNull();
      expect(billingWarning(paid, { ...fresh, paymentPastDueAt: now }, now)).toBe("payment_failed");
    }
  });

  it("halts a paid org once its payment is 3 days past due", () => {
    const pastDue = (days: number) => ({ ...fresh, paymentPastDueAt: now - days * day });
    expect(haltReason(customer(["pro"], { minutes: 500 }), pastDue(2), now)).toBeNull();
    expect(haltReason(customer(["pro"], { minutes: 500 }), pastDue(3), now)).toBe("payment");
  });

  it("halts an org with no plan as no_plan, and gives no second trial (169)", () => {
    // A plan that ended: nothing replaces it once the trial no longer auto-enables.
    expect(haltReason(customer([], { minutes: 0, credits: 0 }), fresh, now)).toBe("no_plan");
    expect(haltReason(customer([], { minutes: 0, credits: 0 }), { ...fresh, trialStartedAt: null }, now)).toBe("no_plan");
    // A signup since 169: no subscription and no balances at all. Not the
    // credit rule's credits_exhausted, which would keep a paid org's fallback.
    expect(haltReason({ id: "org_1" }, { trialStartedAt: null, paymentPastDueAt: null }, now)).toBe("no_plan");
    expect(haltReason({ id: "org_1", subscriptions: [], balances: {} }, fresh, now)).toBe("no_plan");
    // Add-ons and one-off packs are no plan to run on.
    expect(haltReason(customer(["concurrency_pro", "top_up"], { credits: 50 }), fresh, now)).toBe("no_plan");
    // A subscription that isn't active doesn't count.
    expect(
      haltReason(
        { id: "org_1", subscriptions: [{ plan_id: "max", add_on: false, status: "expired" }] },
        { trialStartedAt: null, paymentPastDueAt: null },
        now,
      ),
    ).toBe("no_plan");
    // An org cancelled before 169 got the trial back; its old start ends it.
    expect(
      haltReason(customer(["trial"], { minutes: 600, credits: 10 }), { ...fresh, trialStartedAt: now - 40 * day }, now),
    ).toBe("trial_days");
  });
});
