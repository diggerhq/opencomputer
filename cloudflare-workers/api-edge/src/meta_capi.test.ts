import { afterEach, describe, expect, it, vi } from "vitest";
import { emitBillingEvent } from "./billing_events";
import { fbcFromClick, metaEventBody, purchaseForBillingEvent, sendMetaEvent } from "./meta_capi";
import { metaMatchFromRequest, signupAttributionRow, signupPostHogEvent } from "./signup_attribution";

describe("meta conversions api", () => {
  afterEach(() => vi.restoreAllMocks());

  it("builds fbc from a stored click id", () => {
    expect(fbcFromClick("abc", 1_700_000_000)).toBe("fb.1.1700000000000.abc");
    expect(fbcFromClick(null, 1)).toBeNull();
  });

  it("maps paid plan changes and credit packs to Purchase, nothing else", () => {
    expect(purchaseForBillingEvent("billing.plan_changed", "o1", { kind: "trial_converted", from: "base", to: "max" })).toEqual({
      id: "purchase:o1:max",
      value: 200,
    });
    expect(
      purchaseForBillingEvent("billing.plan_changed", "o1", { kind: "trial_converted", to: "max", promo: "max_first_month" }),
    ).toEqual({ id: "purchase:o1:max", value: 20 });
    expect(purchaseForBillingEvent("billing.plan_changed", "o1", { kind: "upgrade", from: "pro", to: "max" })?.value).toBe(200);
    expect(purchaseForBillingEvent("billing.plan_changed", "o1", { kind: "downgrade", to: "pro" })).toBeNull();
    expect(purchaseForBillingEvent("billing.plan_changed", "o1", { kind: "cancel", to: "base" })).toBeNull();
    expect(purchaseForBillingEvent("billing.credits_purchased", "o1", { amount: 100, auto: false }, 5)).toEqual({
      id: "credits:o1:5",
      value: 100,
    });
    expect(purchaseForBillingEvent("billing.checkout_opened", "o1", { plan: "max" })).toBeNull();
  });

  it("hashes the user id and sends no email", async () => {
    const body = await metaEventBody(
      {
        name: "Purchase",
        id: "purchase:o1:max",
        timeSec: 10,
        sourceUrl: "https://app.opencomputer.dev/billing",
        user: { externalId: "user_1", fbc: "fb.1.1.x", fbp: null, userAgent: "UA" },
        value: 200,
      },
      "TEST1",
    );
    const event = (body.data as Record<string, unknown>[])[0]!;
    expect(event).toMatchObject({
      event_name: "Purchase",
      event_id: "purchase:o1:max",
      action_source: "website",
      custom_data: { value: 200, currency: "USD" },
      user_data: { fbc: "fb.1.1.x", client_user_agent: "UA" },
    });
    const user = event.user_data as Record<string, unknown>;
    expect(user.external_id).toEqual([expect.stringMatching(/^[0-9a-f]{64}$/)]);
    expect(user).not.toHaveProperty("em");
    expect(user).not.toHaveProperty("fbp");
    expect(body.test_event_code).toBe("TEST1");
  });

  it("is off without a token and never throws", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("down"));
    const event = { name: "Purchase" as const, id: "x", timeSec: 1, sourceUrl: "u", user: { externalId: "u1" } };
    await sendMetaEvent({}, event);
    expect(fetchMock).not.toHaveBeenCalled();
    await expect(sendMetaEvent({ META_CAPI_TOKEN: "t" }, event)).resolves.toBeUndefined();
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe("https://graph.facebook.com/v24.0/1692290152295042/events?access_token=t");
  });

  it("sends a paid plan change from the billing funnel, with the owner's stored match keys", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}"));
    const db = {
      prepare: () => ({
        bind: () => ({
          first: async () => ({ user_id: "owner_1", fbclid: "clk", first_seen_at: 100, fbc: null, fbp: "fb.1.2.3", user_agent: "UA" }),
        }),
      }),
    } as unknown as D1Database;
    const env = { META_CAPI_TOKEN: "t", OPENCOMPUTER_DB: db };
    await emitBillingEvent(env, "billing.plan_changed", {
      orgId: "o1",
      data: { from: "base", to: "max", kind: "trial_converted" },
    });
    const meta = fetchMock.mock.calls.find(([url]) => String(url).startsWith("https://graph.facebook.com/"));
    const event = JSON.parse(String(meta?.[1]?.body)).data[0];
    expect(event).toMatchObject({
      event_name: "Purchase",
      event_id: "purchase:o1:max",
      user_data: { fbc: "fb.1.100000.clk", fbp: "fb.1.2.3", client_user_agent: "UA" },
    });
  });

  it("reads Meta's cookies at signup, keeps them out of PostHog", () => {
    const req = new Request("https://app.opencomputer.dev/auth/callback", {
      headers: { cookie: "_fbp=fb.1.1700.99; _fbc=bogus", "user-agent": "UA", "cf-connecting-ip": "1.2.3.4" },
    });
    const meta = metaMatchFromRequest(req);
    expect(meta).toEqual({ fbc: null, fbp: "fb.1.1700.99", userAgent: "UA", ip: "1.2.3.4" });
    const row = signupAttributionRow(
      { userId: "u1", orgId: "o1", client: "web", authMethod: null, planIntent: null, cookie: null, meta },
      1,
    );
    expect(row).toMatchObject({ fbp: "fb.1.1700.99", user_agent: "UA" });
    const ph = JSON.stringify(signupPostHogEvent("phc", row, "o1"));
    expect(ph).not.toContain("fb.1.1700.99");
    expect(ph).not.toContain("UA");
  });
});
