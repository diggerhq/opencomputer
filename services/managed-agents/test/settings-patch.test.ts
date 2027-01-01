// Work 224 step 5: always-on machines are paid before Org counts them (src/http/api/settings-patch.ts).
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { orgOf } from "../src/actors/addresses.js";
import type { Principal } from "../src/auth/principal.js";
import { patchSettings } from "../src/http/api/settings-patch.js";
import { Reply } from "../src/http/api/reply.js";

const admin = (org: string, isAdmin = true): Principal => ({
  org,
  subject: "usr_admin",
  kind: "member",
  via: "dashboard",
  scopes: [],
  audiences: ["org", "member:usr_admin"],
  admin: isAdmin,
  credential: { id: "c", expiresAt: null },
});

function billingThat(answer: (count: number) => { ok: boolean; paid: number; reason?: string }) {
  const calls: number[] = [];
  return { calls, billing: { checkAdmission: async () => ({}) as never, alwaysOnMachines: async (_org: string, count: number) => (calls.push(count), answer(count)) } };
}

const patch = (alwaysOn: number, burst: 0 | 1 | 2 | 4 | 8 = 2) => ({ machines: { alwaysOn, burst, capUsd: 50 } });

describe("always-on machines are paid before they are counted (work 224 step 5)", () => {
  it("stores the count only once billing charged for it", async () => {
    const org = "org-aon-1";
    const { calls, billing } = billingThat((count) => ({ ok: true, paid: count }));
    const response = await patchSettings({ ...env, OPENCOMPUTER_BILLING: billing } as never, admin(org), patch(2), new Reply("r"));
    expect(response.status).toBe(200);
    expect(calls).toEqual([2]);
    expect((await orgOf(env as never, org).machinesSettings()).alwaysOn).toBe(2);
    // The same count again: billing is not asked.
    await patchSettings({ ...env, OPENCOMPUTER_BILLING: billing } as never, admin(org), patch(2, 4), new Reply("r"));
    expect(calls).toEqual([2]);
  });

  it("refuses, storing nothing, when billing refuses or cannot be asked", async () => {
    const org = "org-aon-2";
    const { billing } = billingThat(() => ({ ok: false, paid: 0, reason: "no_payment_method" }));
    const refused = await patchSettings({ ...env, OPENCOMPUTER_BILLING: billing } as never, admin(org), patch(1), new Reply("r"));
    expect(refused.status).toBe(402);
    expect(((await refused.json()) as any).error).toMatchObject({ code: "payment_required", reason: "no_payment_method", field: "machines.alwaysOn" });
    const absent = await patchSettings({ ...env, OPENCOMPUTER_BILLING: undefined } as never, admin(org), patch(1), new Reply("r"));
    expect(absent.status).toBe(402);
    expect((await orgOf(env as never, org).machinesSettings()).alwaysOn).toBe(0);
  });

  it("never asks billing for someone who is not an admin, or a value Org will refuse", async () => {
    const org = "org-aon-3";
    const { calls, billing } = billingThat((count) => ({ ok: true, paid: count }));
    const e = { ...env, OPENCOMPUTER_BILLING: billing } as never;
    expect((await patchSettings(e, admin(org, false), patch(1), new Reply("r"))).status).toBe(403);
    expect((await patchSettings(e, admin(org), { machines: { alwaysOn: 1, burst: 3, capUsd: 50 } } as never, new Reply("r"))).status).toBe(400);
    expect(calls).toEqual([]);
  });

  it("sets billing back when Org refuses the rest of the patch", async () => {
    const org = "org-aon-4";
    const { calls, billing } = billingThat((count) => ({ ok: true, paid: count }));
    const response = await patchSettings({ ...env, OPENCOMPUTER_BILLING: billing } as never, admin(org), { ...patch(1), slackFiles: "nonsense" } as never, new Reply("r"));
    expect(response.status).toBe(400);
    expect(calls).toEqual([1, 0]);
    expect((await orgOf(env as never, org).machinesSettings()).alwaysOn).toBe(0);
  });
});
