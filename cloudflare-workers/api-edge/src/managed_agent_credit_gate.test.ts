import { describe, expect, it, vi } from "vitest";
import {
  enforceManagedAgentCreditGate,
  getManagedAgentBillingAdmission,
  isManagedAgentBillableRequest,
} from "./managed_agent_credit_gate";

class FakeStatement {
  private orgID = "";

  constructor(
    private readonly halted: number | null,
    private readonly haltedAt: number | null,
    private readonly usagePlan: string,
    private readonly plan: string,
    private readonly billingProvider: string,
    private readonly haltReason: string | null,
    private readonly warning: [string, number] | null = null,
    private readonly trialStartedAt: number | null = null,
  ) {}

  bind(orgID: string): this {
    this.orgID = orgID;
    return this;
  }

  async first<T>(): Promise<T | null> {
    expect(this.orgID).toBe("org_test");
    return (this.halted === null
      ? null
      : {
          is_halted: this.halted,
          halted_at: this.haltedAt,
          usage_plan: this.usagePlan,
          plan: this.plan,
          billing_provider: this.billingProvider,
          halt_reason: this.haltReason,
          billing_warning: this.warning?.[0] ?? null,
          billing_warning_at: this.warning?.[1] ?? null,
          trial_started_at: this.trialStartedAt,
        }) as T | null;
  }
}

function env(
  halted: number | null,
  haltedAt: number | null = null,
  usagePlan = "base",
  plan = "free",
  billingProvider = "autumn",
  haltReason: string | null = null,
  warning: [string, number] | null = null,
  trialStartedAt: number | null = null,
) {
  return {
    OPENCOMPUTER_DB: {
      prepare(sql: string) {
        expect(sql).toContain("halt_reason, billing_warning, billing_warning_at");
        return new FakeStatement(halted, haltedAt, usagePlan, plan, billingProvider, haltReason, warning, trialStartedAt);
      },
    } as unknown as D1Database,
  };
}

describe("managed-agent credit admission", () => {
  it.each([
    "/api/managed-agents/sessions",
    "/api/managed-agents/sessions/session_1/turns",
    "/api/managed-agents/sessions/session_1/resume",
    "/api/managed-agents/schedules/daily-review/run",
  ])("recognizes billable POST %s", (path) => {
    expect(isManagedAgentBillableRequest("POST", path)).toBe(true);
  });

  it.each(["pro", "max"])(
    "admits an exhausted %s org onto the fallback model",
    async (plan) => {
      await expect(
        getManagedAgentBillingAdmission(env(1, 1_789_707_077, plan), "org_test"),
      ).resolves.toEqual({
        allowed: true,
        isHalted: true,
        haltedAt: 1_789_707_077,
        reason: null,
        paid: true,
        modelAccess: "fallback",
        usagePlan: plan,
        haltReason: "credits_exhausted",
        warning: null,
        warningSince: null,
        trialEndsAt: null,
      });
      const request = new Request(
        "https://mo-oc-dev.com/api/managed-agents/sessions/session_1/turns",
        { method: "POST" },
      );
      await expect(
        enforceManagedAgentCreditGate(request, env(1, 1_789_707_077, plan), "org_test"),
      ).resolves.toBeNull();
    },
  );

  it.each(["allowance_80", "credits_low"])("suppresses a stored %s warning before the next sync", async (reason) => {
    const billing = env(0, null, "max", "pro", "autumn", null, [reason, 123]);
    expect(await getManagedAgentBillingAdmission(billing, "org_test")).toMatchObject({
      allowed: true, warning: null, warningSince: null,
    });
  });

  it.each(["credits_empty", "payment", "trial_days", "no_plan"])(
    "stops a paid org halted on the work-minute rule (%s)",
    async (reason) => {
      await expect(
        getManagedAgentBillingAdmission(env(1, 1_789_707_077, "pro", "free", "autumn", reason), "org_test"),
      ).resolves.toMatchObject({ allowed: false, isHalted: true, paid: true, modelAccess: null });
    },
  );

  it("allows active organizations and fails open when D1 is unavailable", async () => {
    const request = new Request(
      "https://mo-oc-dev.com/api/managed-agents/sessions/session_1/turns",
      { method: "POST" },
    );
    await expect(
      enforceManagedAgentCreditGate(request, env(0), "org_test"),
    ).resolves.toBeNull();

    const error = new Error("D1 unavailable");
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const brokenEnv = {
      OPENCOMPUTER_DB: {
        prepare() {
          throw error;
        },
      } as unknown as D1Database,
    };
    await expect(
      enforceManagedAgentCreditGate(request, brokenEnv, "org_test"),
    ).resolves.toBeNull();
    expect(consoleError).toHaveBeenCalledWith(
      "managed-agents: credit admission unavailable org=org_test",
      error,
    );
    consoleError.mockRestore();
  });
});
