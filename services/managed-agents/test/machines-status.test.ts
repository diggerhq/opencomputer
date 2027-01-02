// Work 224 step 7: what the Machines tab reads (src/http/api/machines-status.ts).
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Principal } from "../src/auth/principal.js";
import { alwaysOnPreview, machinesStatus } from "../src/http/api/machines-status.js";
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

describe("the always-on preview (work 224)", () => {
  it("says what Save would charge, for admins only, charging nothing", async () => {
    const asked: number[] = [];
    const billing = {
      checkAdmission: async () => ({}) as never,
      alwaysOnPreview: async (_org: string, count: number) => (asked.push(count), { ok: true, paid: 1, count, nowUsd: 533.88, monthlyUsd: count * 600, renewsAt: Date.UTC(2027, 0, 29) }),
    };
    const e = { ...env, OPENCOMPUTER_BILLING: billing } as never;
    const q = (count: string) => new URLSearchParams({ count });
    const ok = await alwaysOnPreview(e, member("org-prev-1"), q("2"), new Reply("r"));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ preview: { count: 2, paid: 1, nowUsd: 533.88, monthlyUsd: 1200, renewsAt: "2027-01-29T00:00:00.000Z" } });
    expect((await alwaysOnPreview(e, { ...member("org-prev-1"), admin: false }, q("2"), new Reply("r"))).status).toBe(403);
    for (const bad of ["-1", "1.5", "x", "17"]) expect((await alwaysOnPreview(e, member("org-prev-1"), q(bad), new Reply("r"))).status).toBe(400);
    const down = { ...env, OPENCOMPUTER_BILLING: { ...billing, alwaysOnPreview: async () => ({ ok: false, paid: 1, count: 2, nowUsd: 0, monthlyUsd: 1200, renewsAt: null, reason: "billing_error" }) } } as never;
    expect((await alwaysOnPreview(down, member("org-prev-1"), q("2"), new Reply("r"))).status).toBe(502);
    expect(asked).toEqual([2]);
  });
});
