import { WorkerEntrypoint } from "cloudflare:workers";

import { selfHealHalt, type AutumnEnv } from "./autumn_webhook";
import { machineMonthUsage, machinesAdmission, machineUsage, type MachineUsage, type MachineUsageReply } from "./machine_usage";
import { previewAlwaysOnMachines, setAlwaysOnMachines, type AlwaysOnPreview, type AlwaysOnReply } from "./always_on";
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

  /** Work 224: sets the always-on machines paid for (the `always_on_machine` add-on's quantity) to `count`. */
  async alwaysOnMachines(orgID: string, count: number): Promise<AlwaysOnReply> {
    return setAlwaysOnMachines(this.env, orgID, count);
  }

  /** Work 224: what `alwaysOnMachines(count)` would charge now and monthly, without charging. */
  async alwaysOnPreview(orgID: string, count: number): Promise<AlwaysOnPreview> {
    return previewAlwaysOnMachines(this.env, orgID, count);
  }

  /** Work 224 step 6: whether a burst machine may be awake: not halted, prepaid credits, this month's machine spend under `capUsd`. */
  async machinesAdmission(orgID: string, capUsd: number): Promise<CiOverflowAdmission> {
    return machinesAdmission(this.env, orgID, capUsd);
  }

  /** Work 224 step 6: whole minutes a burst machine was awake, billed at $0.03 each from prepaid credits. */
  async machineUsage(orgID: string, usage: MachineUsage): Promise<MachineUsageReply> {
    return machineUsage(this.env, orgID, usage);
  }

  /** This month's burst machine minutes and cost, for the Machines tab. */
  async machinesMonthUsage(orgID: string): Promise<{ since: string; minutes: number; cents: number }> {
    return machineMonthUsage(this.env.OPENCOMPUTER_DB, orgID);
  }
}
