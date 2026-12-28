// What `billing.*` stores in Tinybird (work 216): a free-text Autumn `reason`
// and a campaign that is not a plain token are replaced there; Slack's alert
// and PostHog keep the event as it came.
import { afterEach, describe, expect, it, vi } from "vitest";

import { billingTinybirdEvent, emitBillingEvent } from "./billing_events";
import { alertForBillingEvent } from "./slack_alerts";

const env = { TINYBIRD_API_URL: "https://tb.test", TINYBIRD_APPEND_TOKEN: "tb-test" };
const FREE_TEXT = "Your card ending 4242 was declined (jane@example.com)";

const tbData = (name: Parameters<typeof billingTinybirdEvent>[1], data: Record<string, string | number | boolean | null>) =>
  JSON.parse(String(billingTinybirdEvent(env, name, { orgId: "org_1", data }).data));

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("billing.* in Tinybird", () => {
  it("keeps a known payment failure reason and replaces any other", () => {
    expect(tbData("billing.payment_failed", { plan: "top_up", reason: "charge_failed" })).toEqual({ plan: "top_up", reason: "charge_failed" });
    expect(tbData("billing.payment_failed", { plan: "top_up", reason: FREE_TEXT })).toEqual({ plan: "top_up", reason: "other" });
    expect(tbData("billing.payment_failed", { plan: "pro" })).toEqual({ plan: "pro" });
  });

  it("keeps a campaign that is a plain token and replaces any other", () => {
    const changed = (campaign: string) => tbData("billing.plan_changed", { from: "base", to: "pro", kind: "trial_converted", campaign, promo: "launch" });
    expect(changed("hn_launch-2026.12")).toMatchObject({ campaign: "hn_launch-2026.12", promo: "launch" });
    expect(changed("jane@example.com")).toMatchObject({ campaign: "other" });
    expect(changed("a".repeat(65))).toMatchObject({ campaign: "other" });
  });

  it("leaves Slack's alert and PostHog with the reason as Autumn sent it", async () => {
    const alert = alertForBillingEvent({}, "billing.payment_failed", "org_1", { plan: "top_up", reason: FREE_TEXT });
    expect(alert?.extra).toEqual([FREE_TEXT]);

    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response("{}"));
    vi.stubGlobal("fetch", fetchMock);
    await emitBillingEvent({ ...env, POSTHOG_PROJECT_TOKEN: "ph" }, "billing.payment_failed", {
      orgId: "org_1",
      data: { plan: "top_up", reason: FREE_TEXT },
    });
    const body = (host: string) => String(fetchMock.mock.calls.find(([u]) => String(u).startsWith(host))![1]!.body);
    expect(body("https://tb.test")).not.toContain("4242");
    expect(JSON.parse(JSON.parse(body("https://tb.test")).data).reason).toBe("other");
    expect(body("https://us.i.posthog.com")).toContain(FREE_TEXT);
  });
});
