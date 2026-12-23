import { afterEach, describe, expect, it, vi } from "vitest";
import * as autumn from "./autumn_webhook";
import { runBillingClock } from "./billing_clock";

describe("billing clock", () => {
  afterEach(() => vi.restoreAllMocks());

  it("re-projects orgs whose trial, payment grace or trial warning is due", async () => {
    const project = vi.spyOn(autumn, "projectOrg").mockResolvedValue();
    let bound: unknown[] = [];
    let sql = "";
    const env = {
      OPENCOMPUTER_DB: {
        prepare: (q: string) => ({
          bind: (...args: unknown[]) => {
            sql = q;
            bound = args;
            return { all: async () => ({ results: [{ id: "org_a" }, { id: "org_b" }] }) };
          },
        }),
      },
    } as unknown as autumn.AutumnEnv;

    expect(await runBillingClock(env, 1_800_000_000_000)).toBe(2);
    // Least recently updated first, so orgs that stay unhalted can't fill every batch.
    expect(sql).toMatch(/ORDER BY updated_at\s+LIMIT/);
    expect(bound).toEqual([1_800_000_000 - 3 * 86_400, 1_800_000_000 - 3 * 86_400, 50, 1_800_000_000 - 2 * 86_400, 1_800_000_000 - 3_600]);
    // A trial warned about minutes or credits is re-checked hourly, so trial_days can replace it.
    expect(sql).toMatch(/billing_warning IS NULL OR \(billing_warning <> 'trial_days' AND updated_at <= \?5\)/);
    expect(project.mock.calls.map((c) => c[1])).toEqual(["org_a", "org_b"]);
  });

  it("leaves a signup with no plan alone: it is halted already and has no trial clock (169)", async () => {
    vi.spyOn(autumn, "projectOrg").mockResolvedValue();
    let sql = "";
    const env = {
      OPENCOMPUTER_DB: {
        prepare: (q: string) => ({
          bind: () => {
            sql = q;
            return { all: async () => ({ results: [] }) };
          },
        }),
      },
    } as unknown as autumn.AutumnEnv;
    await runBillingClock(env, 1_800_000_000_000);
    expect(sql).toContain("is_halted = 0");
    // Every trial branch compares trial_started_at, which a no-plan signup leaves NULL.
    expect(sql.match(/usage_plan = 'base' AND trial_started_at <= \?\d/g)).toHaveLength(2);
  });
});
