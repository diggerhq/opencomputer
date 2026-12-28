import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleDashboard, type DashboardEnv } from "./dashboard";
import { mintSessionJWT } from "./jwt";
import { promoCheckout, resetPublicPromoMemo, runPromoRevertSweep } from "./promo";
import {
  BFCM_2026,
  activatePromoClaim,
  addMonthsUTC,
  getPromoClaim,
  reservePromoClaim,
} from "./promo_claims";
import {
  USAGE_PLAN_CATALOG,
  syncAutumnToD1,
  usagePlanCustomize,
  type AutumnCustomer,
  type AutumnSyncEnv,
} from "./autumn_webhook";
import { d1Of, schemaDB, type DatabaseSync } from "./test_sqlite_d1";

// Plan promotions (promo.ts / promo_claims.ts): Black Friday 2026 and the Max
// first month, against the real schema in node:sqlite, with Autumn's REST API
// stubbed on fetch.

const SECRET = "promo-test-secret";
const ORG = "org-1";
const USER = "user-1";
const BEFORE_END = Date.parse("2026-11-28T12:00:00Z");
const MAX_ERA = Date.parse("2026-12-12T12:00:00Z");

let db: DatabaseSync;
let env: DashboardEnv;
let customers: Record<string, AutumnCustomer>;
let attachBodies: Array<Record<string, unknown>>;
let attachStatus: number;
let updateBodies: Array<Record<string, unknown>>;
let updateResponse: () => Response;

function addOrg(id: string, usagePlan = "base") {
  db.prepare(
    `INSERT INTO orgs (id, name, slug, plan, home_cell, owner_user_id, created_at, updated_at, usage_plan)
     VALUES (?, ?, ?, 'free', 'c1', ?, 0, 0, ?)`,
  ).run(id, id, id, USER, usagePlan);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(BEFORE_END);
  resetPublicPromoMemo();
  db = schemaDB();
  addOrg(ORG);
  db.prepare("INSERT INTO org_memberships (org_id, user_id, role, created_at) VALUES (?, ?, 'owner', 0)").run(ORG, USER);
  env = {
    OPENCOMPUTER_DB: d1Of(db),
    SESSION_JWT_SECRET: SECRET,
    AUTUMN_SECRET_KEY: "am_sk_test",
    AUTUMN_BASE_URL: "https://autumn.test/v1",
  } as unknown as DashboardEnv;
  customers = {
    [ORG]: { id: ORG, subscriptions: [{ plan_id: "trial", add_on: false, status: "active" }], purchases: [] },
  };
  attachBodies = [];
  attachStatus = 200;
  updateBodies = [];
  updateResponse = () => Response.json({ payment_url: null });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    const customer = url.match(/\/customers\/([^/?]+)/);
    if (customer) {
      const c = customers[decodeURIComponent(customer[1])];
      return c ? Response.json(c) : new Response("not found", { status: 404 });
    }
    if (url.endsWith("/billing.attach")) {
      attachBodies.push(JSON.parse(String(init?.body)));
      if (attachStatus !== 200) return new Response("nope", { status: attachStatus });
      return Response.json({ payment_url: "https://checkout.stripe.test/s" });
    }
    if (url.endsWith("/billing.update")) {
      updateBodies.push(JSON.parse(String(init?.body)));
      return updateResponse();
    }
    return new Response("unexpected", { status: 500 });
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function dash(method: string, sub: string, body?: unknown): Promise<Response> {
  const jwt = await mintSessionJWT(SECRET, ORG, USER, "free");
  const req = new Request(`https://app.test/api/dashboard${sub}`, {
    method,
    headers: { cookie: `oc_session=${jwt}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return handleDashboard(req, env, { waitUntil() {} } as unknown as ExecutionContext, `/api/dashboard${sub}`);
}

function claimRow(org = ORG, promo = "bfcm2026") {
  return db.prepare("SELECT * FROM promo_claims WHERE promo_id = ? AND org_id = ?").get(promo, org) as
    | Record<string, unknown>
    | undefined;
}


describe("claim cap", () => {

  it("activates only once and only for a paid plan", async () => {
    await reservePromoClaim(env.OPENCOMPUTER_DB, BFCM_2026, ORG, "max", BEFORE_END);
    expect(await activatePromoClaim(env.OPENCOMPUTER_DB, ORG, "base", BEFORE_END)).toBe(false);
    expect(await activatePromoClaim(env.OPENCOMPUTER_DB, ORG, "max", BEFORE_END)).toBe(true);
    expect(await activatePromoClaim(env.OPENCOMPUTER_DB, ORG, "max", BEFORE_END + 1000)).toBe(false);
    expect(claimRow()).toMatchObject({ status: "active", plan: "max", early_slot: 1, months: 12 });
    // One claim per org: an active claim is never replaced.
    expect(await reservePromoClaim(env.OPENCOMPUTER_DB, BFCM_2026, ORG, "pro", BEFORE_END)).toBeNull();
  });
});

// The revert Autumn accepts (sandbox, 2026-12-12): billing.update of the plan
// the customer is on, at the catalog terms, nothing prorated.
function revertBody(org: string, plan: "pro" | "max") {
  return {
    customer_id: org,
    plan_id: plan,
    proration_behavior: "none",
    customize: usagePlanCustomize(USAGE_PLAN_CATALOG[plan]),
  };
}

describe("promo revert sweep", () => {
  const DAY = 86_400;
  async function activeClaim(org: string, plan: "pro" | "max", activatedMs: number) {
    if (org !== ORG) addOrg(org);
    await reservePromoClaim(env.OPENCOMPUTER_DB, BFCM_2026, org, plan, activatedMs);
    await activatePromoClaim(env.OPENCOMPUTER_DB, org, plan, activatedMs);
    return (await getPromoClaim(env.OPENCOMPUTER_DB, BFCM_2026, org))!;
  }

  it("reverts in the last day of the promo's last period", async () => {
    // Fill the early slots so this claim gets the 3-month term.
    for (let i = 0; i < 50; i++) await activeClaim(`org-early-${i}`, "pro", BEFORE_END);
    const claim = await activeClaim(ORG, "pro", BEFORE_END);
    expect(claim.months).toBe(3);
    const endsAt = claim.ends_at!;

    // Second month: the current period ends a month before the promo does.
    customers[ORG] = {
      id: ORG,
      subscriptions: [{ plan_id: "pro", add_on: false, status: "active", current_period_end: (endsAt - 30 * DAY) * 1000 }],
    };
    const early = await runPromoRevertSweep(env, (endsAt - 34 * DAY) * 1000);
    expect(early.reverted).toBe(0);
    expect(claimRow()).toMatchObject({ status: "active" });

    // Last month: the current period ends when the promo does. The revert
    // changes the minutes at once, so it waits for the period's last day.
    customers[ORG].subscriptions![0].current_period_end = endsAt * 1000;
    const mid = await runPromoRevertSweep(env, (endsAt - 20 * DAY) * 1000);
    expect(mid).toMatchObject({ checked: 1, reverted: 0 });
    expect(updateBodies).toEqual([]);

    const due = await runPromoRevertSweep(env, (endsAt - 12 * 3_600) * 1000);
    expect(due).toMatchObject({ reverted: 1 });
    expect(updateBodies).toEqual([revertBody(ORG, "pro")]);
    expect(attachBodies).toEqual([]);
    expect(claimRow()).toMatchObject({ status: "reverted" });
  });

  it("reverts at once a claim already past its end", async () => {
    const claim = await activeClaim(ORG, "max", BEFORE_END);
    // The renewal after the claim's end already happened at the promo price.
    customers[ORG] = {
      id: ORG,
      subscriptions: [{ plan_id: "max", add_on: false, status: "active", current_period_end: (claim.ends_at! + 28 * DAY) * 1000 }],
    };
    expect(await runPromoRevertSweep(env, (claim.ends_at! + 2 * DAY) * 1000)).toMatchObject({ reverted: 1 });
    expect(updateBodies).toEqual([revertBody(ORG, "max")]);
  });

  it("ends a claim whose org left the promo plan or scheduled another", async () => {
    const claim = await activeClaim(ORG, "pro", BEFORE_END);
    const other = await activeClaim("org-2", "max", BEFORE_END);
    customers[ORG] = { id: ORG, subscriptions: [{ plan_id: "max", add_on: false, status: "active" }] };
    customers["org-2"] = {
      id: "org-2",
      subscriptions: [
        { plan_id: "max", add_on: false, status: "active", current_period_end: other.ends_at! * 1000 },
        { plan_id: "pro", add_on: false, status: "scheduled" },
      ],
    };
    const out = await runPromoRevertSweep(env, (claim.ends_at! - DAY) * 1000);
    expect(out).toMatchObject({ checked: 2, ended: 2, reverted: 0 });
    expect(attachBodies).toHaveLength(0);
  });

  it("waits out a pending cancellation and gives up after repeated failures", async () => {
    const claim = await activeClaim(ORG, "pro", BEFORE_END);
    const sub = { plan_id: "pro", add_on: false, status: "active", current_period_end: claim.ends_at! * 1000, canceled_at: 1 };
    customers[ORG] = { id: ORG, subscriptions: [sub] };
    let at = (claim.ends_at! - DAY) * 1000;
    await runPromoRevertSweep(env, at);
    expect(claimRow()).toMatchObject({ status: "active" });
    expect(updateBodies).toHaveLength(0);

    sub.canceled_at = null as unknown as number;
    updateResponse = () => new Response("nope", { status: 500 });
    for (let i = 0; i < 5; i++) {
      at += 3_601_000;
      await runPromoRevertSweep(env, at);
    }
    expect(claimRow()).toMatchObject({ status: "revert_failed", revert_attempts: 5 });

    // revert_failed keeps being retried, up to 10 attempts in all.
    for (let i = 0; i < 6; i++) {
      at += 3_601_000;
      await runPromoRevertSweep(env, at);
    }
    expect(updateBodies).toHaveLength(10);
    expect(claimRow()).toMatchObject({ status: "revert_failed", revert_attempts: 10 });
  });
});

describe("Max first month", () => {
  beforeEach(() => vi.setSystemTime(MAX_ERA));

  function maxPlan(periodEndMs?: number) {
    return { plan_id: "max", add_on: false, status: "active", ...(periodEndMs ? { current_period_end: periodEndMs } : {}) };
  }

  it("applies itself to a plan=max checkout as a coupon, once per org", async () => {
    const res = await dash("POST", "/billing/autumn/plan", { plan: "max" });
    expect(res.status).toBe(200);
    // The catalog $200 plan with the one-off $180 reward: no customize.
    expect(attachBodies[0]).toMatchObject({
      plan_id: "max",
      plan_schedule: "immediate",
      success_url: "https://app.test/billing?usage-plan=max&promo=max_first_month",
      discounts: [{ reward_id: "max_first_month" }],
    });
    expect(attachBodies[0].customize).toBeUndefined();
    expect(claimRow(ORG, "max_first_month")).toMatchObject({ status: "pending", plan: "max" });

    customers[ORG] = { id: ORG, subscriptions: [maxPlan()], purchases: [] };
    await syncAutumnToD1(env as unknown as AutumnSyncEnv, ORG);
    expect(claimRow(ORG, "max_first_month")).toMatchObject({
      status: "active",
      early_slot: null,
      months: 1,
      ends_at: Math.floor(addMonthsUTC(MAX_ERA, 1) / 1000),
    });
    expect(db.prepare("SELECT paid_plan_at FROM orgs WHERE id = ?").get(ORG)).toEqual({
      paid_plan_at: Math.floor(MAX_ERA / 1000),
    });
    const promo = await (await dash("GET", "/billing/promo")).json();
    expect(promo).toMatchObject({
      id: "max_first_month",
      eligible: false,
      claim: { plan: "max", months: 1, endsAt: new Date(addMonthsUTC(MAX_ERA, 1)).toISOString() },
    });

    // Once per org: back on the trial later, it pays the catalog price.
    customers[ORG] = { id: ORG, subscriptions: [{ plan_id: "trial", add_on: false, status: "active" }], purchases: [] };
    await syncAutumnToD1(env as unknown as AutumnSyncEnv, ORG);
    attachBodies = [];
    expect((await dash("POST", "/billing/autumn/plan", { plan: "max" })).status).toBe(200);
    expect(attachBodies[0].discounts).toBeUndefined();
    expect((await dash("POST", "/billing/autumn/plan", { plan: "max", promo: "max_first_month" })).status).toBe(409);
  });

  it("is only for orgs that never paid", async () => {
    // Paid once (stamped by an earlier projection), back on the trial now.
    db.prepare("UPDATE orgs SET paid_plan_at = 1 WHERE id = ?").run(ORG);
    expect(((await (await dash("GET", "/billing/promo")).json()) as { eligible: boolean }).eligible).toBe(false);
    expect((await dash("POST", "/billing/autumn/plan", { plan: "max" })).status).toBe(200);
    expect(attachBodies[0].discounts).toBeUndefined();
    const refused = await dash("POST", "/billing/autumn/plan", { plan: "max", promo: "max_first_month" });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: "the promotion is for workspaces that have not had a paid plan" });

    // Held a Black Friday deal, so it paid.
    addOrg("org-bf");
    db.prepare("INSERT INTO promo_claims (promo_id, org_id, plan, status, claimed_at) VALUES ('bfcm2026', 'org-bf', 'pro', 'ended', 0)").run();
    // Autumn lists a paid plan D1 has not projected (here, cancelling).
    addOrg("org-autumn");
    customers["org-autumn"] = {
      id: "org-autumn",
      subscriptions: [{ plan_id: "pro", add_on: false, status: "active", canceled_at: 1 }],
    };
    for (const org of ["org-bf", "org-autumn"]) {
      const out = await promoCheckout(env, org, "max_first_month", "max", MAX_ERA);
      expect(out).toMatchObject({ ok: false, status: 409 });
    }
    expect(claimRow("org-bf", "max_first_month")).toBeUndefined();
  });
});
