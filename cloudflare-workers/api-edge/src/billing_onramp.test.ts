import { afterEach, describe, expect, it, vi } from "vitest";
import {
  activeUsagePlan,
} from "./billing_onramp";
import type { AutumnCustomer } from "./autumn_webhook";

vi.mock("./autumn_webhook", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./autumn_webhook")>()),
  syncAutumnToD1: vi.fn(async () => ({
    customer: { subscriptions: [] },
    creditsRemaining: 10,
    halted: false,
    haltReason: null,
    wasHalted: false,
    usagePlan: "base",
  })),
}));


describe("billing_onramp", () => {
  afterEach(() => vi.restoreAllMocks());

  it("picks the highest active usage plan", () => {
    const customer = {
      subscriptions: [
        { plan_id: "pro", status: "active" },
        { plan_id: "max", status: "canceled" },
      ],
    } as unknown as AutumnCustomer;
    expect(activeUsagePlan(customer)).toBe("pro");
    expect(activeUsagePlan({} as AutumnCustomer)).toBe("base");
  });
});
