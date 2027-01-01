import { env, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import type { ComputerDurableObject } from "../src/actors/computer/durable-object.js";
import { hostToken } from "../src/actors/computer/host-link/host-token.js";
import { isExtraMachine } from "../src/ids/computer-names.js";
import { isId, mintId } from "../src/ids/session-ids.js";

/**
 * Work 224, step 2: an organization's machine after its first is its own Computer, named `mc_…`. It belongs to the
 * organization Org binds it to; its host, its VM and its slot in Org go by its own id. A first machine is unchanged.
 */

const ORIGIN = "https://managedagents.test";
const KEY = "test-computer-host-token-key";
type Stub = DurableObjectStub<ComputerDurableObject>;
const inside = <T,>(stub: Stub, fn: (instance: any) => T) => runInDurableObject(stub, fn as never) as Promise<T>;
const computers = () => (env as unknown as { COMPUTERS: DurableObjectNamespace<ComputerDurableObject> }).COMPUTERS;

async function until<T>(read: () => T, done: (value: T) => boolean, what: string): Promise<T> {
  for (let i = 0; i < 150; i += 1) {
    const value = read();
    if (done(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`${what} not reached`);
}

/** An extra machine of `org`, bound, its other actors stood in for; `machines` records what it told Org. */
async function extra(org: string) {
  const machine = mintId("mc");
  const stub = computers().getByName(machine);
  const published: string[] = [];
  const forHost: string[] = [];
  await stub.bindMachine(org);
  await inside(stub, (instance) => {
    instance.actors.org = () => ({
      forHost: async (m: string) => (forHost.push(m), { sessions: [], admins: [], knowledge: null }),
      acceptMachine: async (slot: { machine: string }) => (published.push(slot.machine), { accepted: true }),
    });
    instance.actors.slack = () => ({ forHost: async () => ({ people: [], slack: null }), import: async () => undefined, billing: async () => "shown" });
  });
  return { machine, stub, published, forHost };
}

describe("an extra machine's Computer (work 224)", () => {
  it("mints `mc_` ids that only extra machines have", () => {
    const id = mintId("mc");
    expect(isId("mc", id)).toBe(true);
    expect(isExtraMachine(id)).toBe(true);
    expect(isExtraMachine("org_01HXYZ")).toBe(false);
    expect(isExtraMachine("pool-abc123def456")).toBe(false);
  });

  it("belongs to the organization, and goes by its own id as a machine", async () => {
    const { machine, stub } = await extra("org-extra-1");
    expect(await inside(stub, (instance) => [instance.accountId(), instance.machineId()])).toEqual(["org-extra-1", machine]);
    // Bound once, to one organization.
    await expect(inside(stub, (instance) => instance.bindMachine("org-other"))).rejects.toThrow();
    await expect(inside(stub, (instance) => instance.bind("org-other"))).rejects.toThrow();
  });

  it("refuses to be bound as anything but an organization's, and a first machine refuses `bindMachine`", async () => {
    await expect(inside(computers().getByName(mintId("mc")), (instance) => instance.bindMachine(mintId("mc")))).rejects.toThrow();
    await expect(inside(computers().getByName("org-extra-first"), (instance) => instance.bindMachine("org-extra-first"))).rejects.toThrow();
  });

  it("takes its own host, under its own id, and tells it the organization", async () => {
    const org = "org-extra-2";
    const { machine, stub, forHost } = await extra(org);
    // The organization's token names another machine's host: this Computer's socket is not its.
    const refused = await stub.fetch(`${ORIGIN}/host?organizationId=${org}`, { headers: { upgrade: "websocket" } });
    expect(refused.status).toBe(403);

    const upgraded = await SELF.fetch(`${ORIGIN}/v1/computer/host?organizationId=${machine}`, { headers: { upgrade: "websocket", authorization: `Bearer ${await hostToken(KEY, machine)}` } });
    const socket = upgraded.webSocket!;
    socket.accept();
    const frames: any[] = [];
    socket.addEventListener("message", (event) => void frames.push(JSON.parse(String(event.data))));
    socket.send(JSON.stringify({ t: "hello", protocol: 9, hostId: machine, version: "test", sessions: [], features: [] }));
    const [welcome] = await until(() => frames.filter((f) => f.t === "welcome"), (all) => all.length > 0, "welcome");
    expect(welcome.org).toBe(org);
    expect(await inside(stub, (instance) => instance.accountId())).toBe(org);
    // What Org holds for a host, it is asked for by machine.
    await until(() => forHost, (all) => all.length > 0, "forHost");
    expect(new Set(forHost)).toEqual(new Set([machine]));
    socket.close();
  });

  it("refuses a start for another machine", async () => {
    const { stub } = await extra("org-extra-3");
    const now = new Date().toISOString();
    const settings = { model: null, effort: null, mode: "auto", speed: null };
    const spec = (machine: string) => ({
      session: {
        id: "cs_0000000000000003", title: "t", status: "idle", archived: false, owner: { id: "usr_1", name: "Ada", email: null },
        origin: { type: "app", client: null, slack: null }, settings, metadata: {}, machine, role: null, createdAt: now, lastActiveAt: now,
      },
      settings, role: null, bot: null,
    }) as never;
    await expect(inside(stub, (instance) => instance.start(spec(mintId("mc"))))).rejects.toThrow(/another machine/);
    await expect(inside(stub, (instance) => instance.start(spec("org-extra-3")))).rejects.toThrow(/another machine/);
  });

  it("leaves a first machine as it was: bound by its name, the organization's id its machine id", async () => {
    const stub = computers().getByName("org-first-1");
    await stub.changed("org").catch(() => undefined);
    expect(await inside(stub, (instance) => [instance.accountId(), instance.machineId(), instance.extraMachine()])).toEqual(["org-first-1", "org-first-1", undefined]);
  });
});
