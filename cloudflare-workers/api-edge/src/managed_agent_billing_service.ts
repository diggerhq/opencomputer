import { WorkerEntrypoint } from "cloudflare:workers";

import { selfHealHalt, type AutumnEnv } from "./autumn_webhook";
import { ciOverflowAdmission, ciOverflowMonthUsage, type CiOverflowAdmission } from "./ci_usage";
import {
  getManagedAgentBillingAdmission,
  type ManagedAgentBillingAdmission,
} from "./managed_agent_credit_gate";

/** Private RPC surface consumed through a Cloudflare service binding. */
export class ManagedAgentBillingService extends WorkerEntrypoint<AutumnEnv> {
  async checkAdmission(orgID: string): Promise<ManagedAgentBillingAdmission> {
    return getManagedAgentBillingAdmission(this.env, orgID, (id) =>
      selfHealHalt(this.env, id),
    );
  }

  /** CI overflow (work 168): credits available and this month's overflow under `capUsd`. */
  async ciOverflowAdmission(orgID: string, capUsd: number): Promise<CiOverflowAdmission> {
    return ciOverflowAdmission(this.env, orgID, capUsd);
  }

  /** This month's CI overflow minutes and cost, for `/ci`. */
  async ciOverflowUsage(orgID: string): Promise<{ since: string; overflowMinutes: number; overflowCents: number }> {
    return ciOverflowMonthUsage(this.env.OPENCOMPUTER_DB, orgID);
  }
}
