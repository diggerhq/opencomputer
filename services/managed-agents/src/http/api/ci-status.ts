// `GET /computer/ci` (work 168): the organization's CI runners as the dashboard's /ci page reads them
// (web src/managed-agents/ci-api.ts ciStatusSchema): its CiQueue's slots, waiting jobs, overflow use
// and newest jobs, and per GitHub installation whether the App may register self-hosted runners.
//
// Invariants:
// - Only an organization installation can hold org runners; a user's is `not_organization`.
// - `runners` is `granted` when the installation grants `organization_self_hosted_runners: write`,
//   `missing` (with where an admin approves it) when not, `unknown` when GitHub did not say.
// - A deployment without the CiQueue answers an empty queue, never an error.
// - `usage` is billing's: this UTC month's metered overflow minutes and cost (api-edge
//   ci_overflow_usage). Where billing cannot say, the queue's zeros stand.

import { ciQueueOf, type ActorEnv } from "../../actors/addresses.js";
import type { CiQueueStatus } from "../../actors/ci-queue/contract.js";
import type { Principal } from "../../auth/principal.js";
import type { ManagedAgentBillingService } from "../../edge/billing-admission.js";
import type { Reply } from "./reply.js";
import { timedDo } from "./request-facts.js";

export type CiStatusEnv = ActorEnv & { ACCOUNTS: DurableObjectNamespace; OPENCOMPUTER_BILLING?: ManagedAgentBillingService };

type Installation = { id: string; githubInstallationId: number | string; accountLogin: string; accountType: string; state: string };

type InstallationAccount = {
  listGitHubInstallations(): Promise<Installation[]>;
  gitHubInstallationPermissions(installationId: string): Promise<Record<string, string> | null>;
};

export interface CiInstallationView {
  id: string;
  accountLogin: string;
  accountType: string;
  runners: "granted" | "missing" | "not_organization" | "unknown";
  approveUrl: string | null;
}

/** The runner-permission state of one installation. */
export function runnerPermission(i: Installation, permissions: Record<string, string> | null): CiInstallationView {
  const base = { id: i.id, accountLogin: i.accountLogin, accountType: i.accountType };
  if (i.accountType !== "Organization") return { ...base, runners: "not_organization", approveUrl: null };
  if (!permissions) return { ...base, runners: "unknown", approveUrl: null };
  if (permissions.organization_self_hosted_runners === "write") return { ...base, runners: "granted", approveUrl: null };
  return {
    ...base,
    runners: "missing",
    approveUrl: `https://github.com/organizations/${encodeURIComponent(i.accountLogin)}/settings/installations/${encodeURIComponent(String(i.githubInstallationId))}`,
  };
}

export function emptyCiStatus(now: Date): CiQueueStatus {
  return {
    slots: { guaranteed: 0, burst: 0, busy: 0 },
    queued: 0,
    usage: { since: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString(), overflowMinutes: 0, overflowCents: 0 },
    jobs: [],
  };
}

export async function ciStatus(env: CiStatusEnv, p: Principal, out: Reply): Promise<Response> {
  const account = env.ACCOUNTS.getByName(p.org) as unknown as InstallationAccount;
  const queue = ciQueueOf(env, p.org);
  const billing = env.OPENCOMPUTER_BILLING;
  const [installations, status, usage] = await Promise.all([
    timedDo(out.facts, account.listGitHubInstallations()),
    queue ? timedDo(out.facts, queue.status()) : Promise.resolve(emptyCiStatus(new Date())),
    billing?.ciOverflowUsage ? billing.ciOverflowUsage(p.org).catch(() => null) : Promise.resolve(null),
  ]);
  const views = await Promise.all(
    installations
      .filter((i) => i.state === "active")
      .map(async (i) => {
        if (i.accountType !== "Organization") return runnerPermission(i, null);
        const permissions = await timedDo(out.facts, account.gitHubInstallationPermissions(i.id)).catch(() => null);
        return runnerPermission(i, permissions);
      }),
  );
  return out.send(200, { github: { installations: views }, ...status, ...(usage ? { usage } : {}) });
}
