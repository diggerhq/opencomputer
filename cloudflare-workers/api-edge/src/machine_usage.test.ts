import { afterEach, describe, expect, it, vi } from "vitest";

import type { AutumnEnv } from "./autumn_webhook";
import { MACHINE_MINUTE_USD, machineMonthUsage, machinesAdmission, machineUsage } from "./machine_usage";

function fakeDB(answers: { halted?: number; spent?: number } = {}) {
  const rows: unknown[][] = [];
  const db = {
    prepare: (sql: string) => ({
      bind: (...args: unknown[]) => ({
        first: async () => {
          if (sql.includes("FROM orgs")) return { is_halted: answers.halted ?? 0 };
          if (sql.includes("machine_usage")) return { spent: answers.spent ?? 0, minutes: 0 };
          return null;
        },
        run: async () => {
          if (sql.includes("INSERT INTO machine_usage")) rows.push(args);
          return { meta: { changes: 1 } };
        },
      }),
    }),
  } as unknown as D1Database;
  return { db, rows };
}

const env = (db: D1Database): AutumnEnv =>
  ({ AUTUMN_SECRET_KEY: "k", AUTUMN_BASE_URL: "https://autumn.test/v1", AUTUMN_WEBHOOK_SECRET: "w", EVENT_SECRET: "e", AGENT_RUNTIME_USAGE_HMAC_SECRET: "u", OPENCOMPUTER_DB: db }) as AutumnEnv;

function autumn(credits: number | null) {
  const tracked: { body: any; key: string | null }[] = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (String(url).includes("/customers/")) return Response.json({ id: "org_1", balances: credits === null ? {} : { credits: { granted: 100, remaining: credits } } });
    tracked.push({ body: JSON.parse(String(init?.body)), key: new Headers(init?.headers).get("Idempotency-Key") });
    return Response.json({ balance: { remaining: 5 } });
  });
  return tracked;
}

afterEach(() => vi.unstubAllGlobals());

const MC = "mc_0123456789abcdef";

describe("burst machine billing (work 224 step 6)", () => {
  it("admits a burst machine only with prepaid credits, under the cap, not halted", async () => {
    autumn(null);
    expect(await machinesAdmission(env(fakeDB().db), "org_1", 50)).toMatchObject({ allowed: false, reason: "insufficient_credits" });
    autumn(0);
    expect(await machinesAdmission(env(fakeDB().db), "org_1", 50)).toMatchObject({ allowed: false, reason: "insufficient_credits" });
    autumn(10);
    expect(await machinesAdmission(env(fakeDB({ spent: 50 }).db), "org_1", 50)).toMatchObject({ allowed: false, reason: "cap_reached", spentUsd: 50 });
    expect(await machinesAdmission(env(fakeDB().db), "org_1", 0)).toMatchObject({ allowed: false, reason: "cap_reached" });
    expect(await machinesAdmission(env(fakeDB({ halted: 1 }).db), "org_1", 50)).toMatchObject({ allowed: false, reason: "halted" });
    expect(await machinesAdmission(env(fakeDB({ spent: 12.5 }).db), "org_1", 50)).toEqual({ allowed: true, reason: null, spentUsd: 12.5 });
  });

  it("records each report for the cap, and tracks its cost in micro-dollars under its own key", async () => {
    const tracked = autumn(10);
    const { db, rows } = fakeDB();
    const wokeAt = Date.parse("2027-01-15T10:00:00Z");
    const reply = await machineUsage(env(db), "org_1", { machine: MC, wokeAt, fromMinute: 0, toMinute: 5 });
    expect(MACHINE_MINUTE_USD).toBe(0.03);
    expect(reply).toEqual({ ok: true, minutes: 5, costUsd: 0.15, remaining: 5 });
    expect(rows[0]).toEqual(["org_1", MC, wokeAt, 0, 5, "2027-01", 5, 0.15, expect.any(Number)]);
    expect(tracked[0]!.body).toMatchObject({ customer_id: "org_1", feature_id: "machine_spend", value: 150_000 });
    expect(tracked[0]!.key).toBe(`machine-org_1-${MC}-${wokeAt}-0-5`);
  });

  it("refuses a report that is not whole minutes of an extra machine", async () => {
    autumn(10);
    const e = env(fakeDB().db);
    await expect(machineUsage(e, "org_1", { machine: "org_1", wokeAt: 1, fromMinute: 0, toMinute: 1 })).rejects.toThrow();
    await expect(machineUsage(e, "org_1", { machine: MC, wokeAt: 1, fromMinute: 3, toMinute: 3 })).rejects.toThrow();
    await expect(machineUsage(e, "org_1", { machine: MC, wokeAt: 1, fromMinute: 0.5, toMinute: 2 })).rejects.toThrow();
  });

  it("sums the month's minutes and cost, in all and per machine (step 7)", async () => {
    const rows = [
      { machine: "mc_a", minutes: 12, spent: 0.36 },
      { machine: "mc_b", minutes: 3, spent: 0.09 },
    ];
    let bound: unknown[] = [];
    const db = {
      prepare: () => ({ bind: (...args: unknown[]) => ((bound = args), { all: async () => ({ results: rows }) }) }),
    } as unknown as D1Database;
    const usage = await machineMonthUsage(db, "org_1", Date.parse("2027-01-20T00:00:00Z"));
    expect(bound).toEqual(["org_1", "2027-01"]);
    expect(usage).toEqual({
      since: "2027-01-01T00:00:00.000Z",
      minutes: 15,
      cents: 45,
      machines: [
        { machine: "mc_a", minutes: 12, cents: 36 },
        { machine: "mc_b", minutes: 3, cents: 9 },
      ],
    });
  });
});
