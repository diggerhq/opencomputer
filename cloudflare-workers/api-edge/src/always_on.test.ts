import { afterEach, describe, expect, it, vi } from "vitest";

import { paidAlwaysOn, previewAlwaysOnMachines, setAlwaysOnMachines } from "./always_on";

function db(halted = 0) {
  return {
    prepare: () => ({ bind: () => ({ first: async () => ({ is_halted: halted }) }) }),
  } as unknown as D1Database;
}

const env = (halted = 0) => ({ AUTUMN_SECRET_KEY: "k", AUTUMN_BASE_URL: "https://autumn.test/v1", OPENCOMPUTER_DB: db(halted) });

function customer(quantity: number | null) {
  return quantity === null
    ? { id: "org_1", subscriptions: [], balances: {} }
    : { id: "org_1", subscriptions: [{ plan_id: "always_on_machine", add_on: true, status: "active" }], balances: { always_on_machines: { granted: quantity, remaining: quantity } } };
}

function autumn(quantity: number | null, attach: Record<string, unknown> = { code: "updated_product_successfully" }) {
  const calls: { url: string; body: any }[] = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url: String(url), body });
    if (String(url).includes("/customers/")) return Response.json(customer(quantity));
    return Response.json(attach);
  });
  return calls;
}

afterEach(() => vi.unstubAllGlobals());

describe("always-on machines (work 224 step 5)", () => {
  it("counts only an active add-on's quantity as paid", () => {
    expect(paidAlwaysOn(null)).toBe(0);
    expect(paidAlwaysOn(customer(null) as any)).toBe(0);
    expect(paidAlwaysOn(customer(3) as any)).toBe(3);
    expect(paidAlwaysOn({ ...customer(3), subscriptions: [{ plan_id: "always_on_machine", status: "expired" }] } as any)).toBe(0);
  });

  it("buys more with the card on file, at the new quantity", async () => {
    const calls = autumn(1);
    await expect(setAlwaysOnMachines(env(), "org_1", 3)).resolves.toEqual({ ok: true, paid: 3 });
    const attach = calls.find((c) => c.url.endsWith("/attach"));
    expect(attach?.body).toEqual({ customer_id: "org_1", product_id: "always_on_machine", options: [{ feature_id: "always_on_machines", quantity: 3 }] });
  });

  it("buys nothing when Autumn would need a checkout, or the org is halted", async () => {
    autumn(0, { code: "checkout_created", checkout_url: "https://stripe.test" });
    await expect(setAlwaysOnMachines(env(), "org_1", 1)).resolves.toEqual({ ok: false, paid: 0, reason: "no_payment_method" });
    const calls = autumn(0);
    await expect(setAlwaysOnMachines(env(1), "org_1", 1)).resolves.toEqual({ ok: false, paid: 0, reason: "halted" });
    expect(calls.some((c) => c.url.endsWith("/attach"))).toBe(false);
  });

  it("does nothing when the count is already paid, and cancels at period end for 0", async () => {
    let calls = autumn(2);
    await expect(setAlwaysOnMachines(env(), "org_1", 2)).resolves.toEqual({ ok: true, paid: 2 });
    expect(calls.filter((c) => !c.url.includes("/customers/"))).toEqual([]);
    calls = autumn(2);
    await expect(setAlwaysOnMachines(env(1), "org_1", 0)).resolves.toEqual({ ok: true, paid: 0 });
    expect(calls.find((c) => c.url.endsWith("/cancel"))?.body).toEqual({ customer_id: "org_1", product_id: "always_on_machine", cancel_immediately: false });
  });

  it("refuses when Autumn fails, keeping what was paid", async () => {
    vi.stubGlobal("fetch", async (url: string) => (String(url).includes("/customers/") ? Response.json(customer(1)) : new Response("boom", { status: 500 })));
    vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(setAlwaysOnMachines(env(), "org_1", 2)).resolves.toEqual({ ok: false, paid: 1, reason: "billing_error" });
  });
  it("previews a first purchase with preview_attach and a change with preview_update, charging nothing", async () => {
    const preview = { total: 533.8811, line_items: [{ plan_id: "always_on_machine", period: { end: 1801240365000 } }], next_cycle: { starts_at: 1801240365000 } };
    let calls = autumn(0, preview);
    await expect(previewAlwaysOnMachines(env(), "org_1", 1)).resolves.toEqual({ ok: true, paid: 0, count: 1, nowUsd: 533.88, monthlyUsd: 600, renewsAt: 1801240365000 });
    expect(calls.find((c) => c.url.endsWith("/billing.preview_attach"))?.body).toEqual({ customer_id: "org_1", plan_id: "always_on_machine", feature_quantities: [{ feature_id: "always_on_machines", quantity: 1 }] });
    calls = autumn(2, { ...preview, total: -533.8811 });
    await expect(previewAlwaysOnMachines(env(), "org_1", 1)).resolves.toMatchObject({ ok: true, paid: 2, nowUsd: -533.88, monthlyUsd: 600 });
    expect(calls.some((c) => c.url.endsWith("/billing.preview_update"))).toBe(true);
    expect(calls.some((c) => /\/(attach|cancel)$/.test(c.url))).toBe(false);
  });

  it("previews 0 as nothing now, running to the period's end, and a failure as a refusal", async () => {
    autumn(1, { total: -533.88, next_cycle: { starts_at: 1801240365000 } });
    await expect(previewAlwaysOnMachines(env(), "org_1", 0)).resolves.toEqual({ ok: true, paid: 1, count: 0, nowUsd: 0, monthlyUsd: 0, renewsAt: 1801240365000 });
    vi.stubGlobal("fetch", async (url: string) => (String(url).includes("/customers/") ? Response.json(customer(1)) : new Response("boom", { status: 500 })));
    vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(previewAlwaysOnMachines(env(), "org_1", 2)).resolves.toMatchObject({ ok: false, paid: 1, reason: "billing_error" });
  });
});
