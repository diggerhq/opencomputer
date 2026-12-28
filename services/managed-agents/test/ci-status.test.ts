// Work 168 PR 5: GET /computer/ci reports billing's metered overflow minutes and cost
// (src/http/api/ci-status.ts), and the queue's zeros where billing cannot say.

import { describe, expect, it } from "vitest";

import type { CiQueueStatus } from "../src/actors/ci-queue/contract.js";
import type { Principal } from "../src/auth/principal.js";
import type { ManagedAgentBillingService } from "../src/edge/billing-admission.js";
import { ciStatus, emptyCiStatus, type CiStatusEnv } from "../src/http/api/ci-status.js";
import { Reply } from "../src/http/api/reply.js";

const queued: CiQueueStatus = { ...emptyCiStatus(new Date(Date.UTC(2026, 11, 11))), slots: { guaranteed: 4, burst: 8, busy: 1 } };

function env(billing?: Partial<ManagedAgentBillingService>): CiStatusEnv {
  const ns = (rpc: object) => ({ getByName: () => rpc }) as unknown as DurableObjectNamespace;
  return {
    ACCOUNTS: ns({ listGitHubInstallations: async () => [], gitHubInstallationPermissions: async () => null }),
    CI_QUEUE: ns({ status: async () => queued }),
    ...(billing ? { OPENCOMPUTER_BILLING: billing as ManagedAgentBillingService } : {}),
  } as unknown as CiStatusEnv;
}

const principal = { org: "org_1" } as Principal;

describe("GET /computer/ci usage", () => {
  it("is billing's month of overflow", async () => {
    const usage = { since: "2026-12-01T00:00:00.000Z", overflowMinutes: 1234, overflowCents: 148.08 };
    const asked: string[] = [];
    const res = await ciStatus(env({ ciOverflowUsage: async (org) => (asked.push(org), usage) }), principal, new Reply("r1"));
    const body = (await res.json()) as CiQueueStatus;
    expect(asked).toEqual(["org_1"]);
    expect(body.usage).toEqual(usage);
    expect(body.slots.busy).toBe(1);
  });

  it("keeps the queue's zeros when billing fails or predates CI overflow", async () => {
    for (const billing of [{ ciOverflowUsage: async () => Promise.reject(new Error("down")) }, {}, undefined]) {
      const res = await ciStatus(env(billing as Partial<ManagedAgentBillingService> | undefined), principal, new Reply("r1"));
      expect(((await res.json()) as CiQueueStatus).usage).toEqual(queued.usage);
    }
  });
});
