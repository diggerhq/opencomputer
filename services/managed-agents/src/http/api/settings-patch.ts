// `PATCH /computer/settings` (work 224 step 5): an organization's settings, and always-on machines paid before they
// exist. Always-on machines are billed flat per machine per month (design 036 section 2, $600), so a change to
// `machines.alwaysOn` first sets the quantity billing charges for (api-edge always_on.ts): the card on file is charged
// for more, fewer end at the period's end. Only what billing confirms is stored.
//
// Invariants:
// - No always-on machine without a paid one: when billing is absent or refuses, the patch is refused (402) and
//   nothing is stored.
// - Billing is asked only for an admin's valid `machines` value whose `alwaysOn` differs from the stored one; anything
//   else goes straight to Org, which refuses it as before.
// - When Org refuses the patch after billing changed the quantity, billing is set back to the stored count.

import { orgOf, type ActorEnv } from "../../actors/addresses.js";
import type { OrgSettingsPatch } from "../../actors/org/contract.js";
import { checkMachinesPatch } from "../../actors/org/machines.js";
import type { Principal } from "../../auth/principal.js";
import { isMember } from "../../actors/org/who-may.js";
import type { ManagedAgentBillingService } from "../../edge/billing-admission.js";
import { refusalOf, type Reply } from "./reply.js";

export type SettingsEnv = ActorEnv & { OPENCOMPUTER_BILLING?: ManagedAgentBillingService };

export async function patchSettings(env: SettingsEnv, p: Principal, patch: OrgSettingsPatch, out: Reply): Promise<Response> {
  const org = orgOf(env, p.org);
  const wanted = alwaysOnWanted(p, patch);
  const before = wanted === null ? null : (await org.machinesSettings()).alwaysOn;
  if (wanted !== null && wanted !== before) {
    const billing = env.OPENCOMPUTER_BILLING;
    if (!billing?.alwaysOnMachines) return out.error(402, "billing_unavailable", "Always-on machines cannot be bought here yet.", { field: "machines.alwaysOn" });
    const paid = await billing.alwaysOnMachines(p.org, wanted).catch(() => ({ ok: false, paid: before!, reason: "billing_error" }));
    if (!paid.ok) {
      const message = paid.reason === "no_payment_method" ? "Add a card on the billing page to buy always-on machines." : paid.reason === "halted" ? "This organization's billing is halted." : "Billing could not change always-on machines; try again.";
      return out.error(402, "payment_required", message, { field: "machines.alwaysOn", reason: paid.reason ?? "billing_error", paid: paid.paid });
    }
  }
  const r = await org.setSettings(p, patch);
  if (!r.ok && wanted !== null && wanted !== before) await env.OPENCOMPUTER_BILLING?.alwaysOnMachines?.(p.org, before!).catch(() => undefined);
  return r.ok ? out.send(200, { settings: r.settings }) : refusalOf(out, r);
}

/** The always-on count an admin's valid `machines` value asks for, else null. */
function alwaysOnWanted(p: Principal, patch: OrgSettingsPatch): number | null {
  if (!(isMember(p) && p.admin) || !patch || typeof patch !== "object" || patch.machines === undefined) return null;
  const checked = checkMachinesPatch(patch.machines);
  return checked.ok ? checked.patch.alwaysOn : null;
}
