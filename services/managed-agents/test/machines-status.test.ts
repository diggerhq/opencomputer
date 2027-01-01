// Work 224 step 7: what the Machines tab reads (src/http/api/machines-status.ts).
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Principal } from "../src/auth/principal.js";
import { machinesStatus } from "../src/http/api/machines-status.js";
import { patchSettings } from "../src/http/api/settings-patch.js";
import { Reply } from "../src/http/api/reply.js";

const member = (org: string): Principal => ({
  org,
  subject: "usr_admin",
  kind: "member",
  via: "dashboard",
  scopes: [],
  audiences: ["org", "member:usr_admin"],
  admin: true,
  credential: { id: "c", expiresAt: null },
});

describe("the Machines tab (work 224 step 7)", () => {
  it("lists each machine with its kind, state and this month's minutes, and the settings and prices", async () => {
    const org = "org-mtab-1";
    let extra = "";
    const billing = {
      checkAdmission: async () => ({}) as never,
      alwaysOnMachines: async (_org: string, count: number) => ({ ok: true, paid: count }),
      machinesMonthUsage: async () => ({ since: "2027-01-01T00:00:00.000Z", minutes: 7, cents: 21, machines: [{ machine: extra, minutes: 7, cents: 21 }] }),
    };
    const e = { ...env, OPENCOMPUTER_BILLING: billing } as never;
    expect((await patchSettings(e, member(org), { machines: { alwaysOn: 1, burst: 2, capUsd: 40 } }, new Reply("r"))).status).toBe(200);

    const first = (await (await machinesStatus({ ...env, OPENCOMPUTER_BILLING: undefined } as never, member(org), new Reply("r"))).json()) as any;
    extra = first.machines.find((m: any) => m.kind === "burst").id;
    const body = (await (await machinesStatus(e, member(org), new Reply("r"))).json()) as any;

    expect(body.machines.map((m: any) => [m.n, m.kind, m.state])).toEqual([
      [1, "main", "asleep"],
      [2, "alwaysOn", "asleep"],
      [3, "burst", "asleep"],
      [4, "burst", "asleep"],
    ]);
    expect(body.machines[0].id).toBe(org);
    expect(body.machines.find((m: any) => m.id === extra)).toMatchObject({ threads: 0, minutes: 7, spentUsd: 0.21 });
    expect(body.usage).toEqual({ since: "2027-01-01T00:00:00.000Z", minutes: 7, spentUsd: 0.21, capUsd: 40 });
    expect(body.settings).toMatchObject({ alwaysOn: 1, burst: 2, capUsd: 40 });
    expect(body.prices).toEqual({ alwaysOnMonthlyUsd: 600, burstMinuteUsd: 0.03 });
    // Without billing, zeros stand.
    expect(first.usage).toMatchObject({ minutes: 0, spentUsd: 0, capUsd: 40 });
  });
});
