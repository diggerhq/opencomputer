// `GET /computer/machines` (work 224 step 7): the organization's machines as the dashboard's Machines tab reads them
// (web src/managed-agents/machines-api.ts): each machine's number, kind and state, threads running on it, and this
// month's minutes and spend; the month's burst totals against the cap; the settings; and both prices.
//
// Invariants:
// - `state` is `awake` when the machine's host is connected to the first machine's Computer, `waking` when its VM is
//   on its way up (Org's last published state), else `asleep`. The first machine is never billed per minute.
// - Usage is billing's (api-edge machine_usage.ts). Where billing cannot say, zeros stand, never an error.
// - Prices are what billing charges: $600 per always-on machine a month (always_on.ts), $0.03 a burst machine-minute
//   (machine_usage.ts).

import { computerOf, orgOf, type ActorEnv } from "../../actors/addresses.js";
import { isMember } from "../../actors/org/contract.js";
import { MAX_ALWAYS_ON } from "../../actors/org/machines.js";
import type { Principal } from "../../auth/principal.js";
import type { ManagedAgentBillingService } from "../../edge/billing-admission.js";
import type { Reply } from "./reply.js";

export type MachinesStatusEnv = ActorEnv & { OPENCOMPUTER_BILLING?: ManagedAgentBillingService };

export const MACHINE_PRICES = { alwaysOnMonthlyUsd: 600, burstMinuteUsd: 0.03 } as const;

const WAKING = new Set(["provisioning", "waking", "resizing"]);

export async function machinesStatus(env: MachinesStatusEnv, p: Principal, out: Reply): Promise<Response> {
  const org = orgOf(env, p.org);
  const billing = env.OPENCOMPUTER_BILLING;
  const now = new Date();
  const [listed, settings, view, usage] = await Promise.all([
    org.machines(),
    org.machinesSettings(),
    computerOf(env, p.org).machinesView().catch(() => [] as Array<{ n: number; awake: boolean; busy: number }>),
    billing?.machinesMonthUsage ? billing.machinesMonthUsage(p.org).catch(() => null) : Promise.resolve(null),
  ]);
  const seen = new Map(view.map((v) => [v.n, v]));
  const used = new Map((usage?.machines ?? []).map((m) => [m.machine, m]));
  const machines = listed.map((m) => {
    const here = seen.get(m.n);
    const state = here?.awake ? "awake" : m.state && WAKING.has(m.state) ? "waking" : "asleep";
    const spend = used.get(m.id);
    return { id: m.id, n: m.n, kind: m.kind, state, threads: here?.busy ?? 0, minutes: spend?.minutes ?? 0, spentUsd: (spend?.cents ?? 0) / 100 };
  });
  const since = usage?.since ?? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
  return out.send(200, {
    machines,
    usage: { since, minutes: usage?.minutes ?? 0, spentUsd: (usage?.cents ?? 0) / 100, capUsd: settings.capUsd },
    settings,
    prices: MACHINE_PRICES,
  });
}

/**
 * `GET /computer/machines/always-on-preview?count=N`: what Save would charge for `count` always-on machines, asked of
 * billing without buying (api-edge always_on.ts previewAlwaysOnMachines), so the Machines tab can say it first. Admins
 * only, like the change itself. `nowUsd` is charged now, prorated (negative: credited); `monthlyUsd` from `renewsAt`.
 */
export async function alwaysOnPreview(env: MachinesStatusEnv, p: Principal, query: URLSearchParams, out: Reply): Promise<Response> {
  if (!(isMember(p) && p.admin)) return out.error(403, "admin_required", "Only an admin can buy always-on machines.");
  const raw = query.get("count") ?? "";
  const count = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isInteger(count) || count > MAX_ALWAYS_ON) return out.error(400, "invalid_request", `count is a whole number from 0 to ${MAX_ALWAYS_ON}.`, { field: "count" });
  const billing = env.OPENCOMPUTER_BILLING;
  if (!billing?.alwaysOnPreview) return out.error(402, "billing_unavailable", "Always-on machines cannot be bought here yet.");
  const preview = await billing.alwaysOnPreview(p.org, count).catch(() => null);
  if (!preview?.ok) return out.error(502, "billing_error", "Billing could not say what this costs; try again.");
  const { paid, nowUsd, monthlyUsd, renewsAt } = preview;
  return out.send(200, { preview: { count, paid, nowUsd, monthlyUsd, renewsAt: renewsAt === null ? null : new Date(renewsAt).toISOString() } });
}
