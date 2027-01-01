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

/** The organization's main Computer, its other actors stood in for. */
async function mainOf(org: string): Promise<Stub> {
  const stub = computers().getByName(org);
  await stub.changed("org").catch(() => undefined);
  await inside(stub, (instance) => {
    instance.actors.org = () => ({
      forHost: async () => ({ sessions: [], admins: [], knowledge: null }),
      acceptMachine: async () => ({ accepted: true }),
    });
    instance.actors.slack = () => ({ forHost: async () => ({ people: [], slack: null }), import: async () => undefined, billing: async () => "shown" });
  });
  return stub;
}

/** A host dialing as `machine` through the edge, and saying hello. */
async function connect(machine: string, headers: Record<string, string> = {}, features: string[] = []) {
  const upgraded = await SELF.fetch(`${ORIGIN}/v1/computer/host?organizationId=${machine}`, { headers: { ...headers, upgrade: "websocket", authorization: `Bearer ${await hostToken(KEY, machine)}` } });
  const socket = upgraded.webSocket!;
  socket.accept();
  const frames: any[] = [];
  const state = { socket, frames, closed: false, next: (t: string) => until(() => frames.find((f) => f.t === t), (f) => f !== undefined, t) };
  socket.addEventListener("message", (event) => void frames.push(JSON.parse(String(event.data))));
  socket.addEventListener("close", () => void (state.closed = true));
  socket.send(JSON.stringify({ t: "hello", protocol: 9, hostId: machine, version: "test", sessions: [], features }));
  return state;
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

  it("checks its own host, and hands it to the organization's main Computer, which welcomes it with the organization", async () => {
    const org = "org-extra-2";
    const { machine, stub } = await extra(org);
    const main = await mainOf(org);
    // The organization's token names another machine's host: this Computer's socket is not its.
    const refused = await stub.fetch(`${ORIGIN}/host?organizationId=${org}`, { headers: { upgrade: "websocket" } });
    expect(refused.status).toBe(403);

    const host = await connect(machine);
    const welcome = await host.next("welcome");
    expect(welcome.org).toBe(org);
    // The first machine's tunnel is not an extra's.
    expect(welcome.preview).toBeUndefined();
    // The socket is held by the main Computer, tagged with the machine.
    expect(await inside(main, (instance) => instance.ctx.getWebSockets().map((ws: WebSocket) => instance.machineOf(ws)))).toEqual([machine]);
    expect(await inside(stub, (instance) => instance.ctx.getWebSockets().length)).toBe(0);
    host.socket.close();
  });

  it("refuses the machine header from outside: the edge strips it, and the main Computer takes only an `mc_` id", async () => {
    const org = "org-extra-5";
    const main = await mainOf(org);
    const forged = await main.fetch(`${ORIGIN}/host?organizationId=${org}`, { headers: { upgrade: "websocket", authorization: `Bearer ${await hostToken(KEY, org)}`, "x-oc-extra-machine": "org-other" } });
    expect(forged.status).toBe(403);
    const host = await connect(org, { "x-oc-extra-machine": mintId("mc") });
    await host.next("welcome");
    expect(await inside(main, (instance) => instance.ctx.getWebSockets().map((ws: WebSocket) => instance.machineOf(ws)))).toEqual([null]);
    host.socket.close();
  });

  it("sends each session's frames to its machine's host, and the organization's to every host", async () => {
    const org = "org-extra-4";
    const { machine } = await extra(org);
    const main = await mainOf(org);
    const first = await connect(org);
    await first.next("welcome");
    const other = await connect(machine);
    await other.next("welcome");
    await inside(main, (instance) => {
      const row = "INSERT INTO sessions (runner_key, session_id, team_id, channel_id, thread_ts, title, created_at, updated_at, host_machine) VALUES (?, ?, 't', 'c', 'ts', 't', 0, 0, ?)";
      instance.ctx.storage.sql.exec(row, "key-first", "cs_00000000000000f1", null);
      instance.ctx.storage.sql.exec(row, "key-extra", "cs_00000000000000e1", machine);
    });
    first.frames.length = 0;
    other.frames.length = 0;
    await inside(main, (instance) => {
      instance.send({ t: "connection-granted", sessionKey: "key-extra", service: "linear" });
      instance.send({ t: "connection-granted", sessionKey: "key-first", service: "gmail" });
      instance.send({ t: "people", people: [] });
    });
    await until(() => first.frames.length + other.frames.length, (n) => n >= 4, "frames");
    expect(first.frames.map((f) => [f.t, f.sessionId])).toEqual([["connection-granted", "cs_00000000000000f1"], ["people", undefined]]);
    expect(other.frames.map((f) => [f.t, f.sessionId])).toEqual([["connection-granted", "cs_00000000000000e1"], ["people", undefined]]);

    // A second host of the same machine replaces the first; the first machine's host stays.
    const again = await connect(machine);
    await again.next("welcome");
    await until(() => other.closed, (closed) => closed, "replaced");
    expect(first.closed).toBe(false);
    // The extra's host going leaves the first machine's standing.
    again.socket.close();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await inside(main, (instance) => instance.hostOf(null) !== undefined)).toBe(true);
    first.socket.close();
  });

  it("places a session on the least-loaded awake machine, the first one until it is full, and keeps a runner that is up", async () => {
    const org = "org-extra-6";
    const { machine } = await extra(org);
    const main = await mainOf(org);
    const first = await connect(org);
    await first.next("welcome");
    const other = await connect(machine);
    await other.next("welcome");
    const placed = (id: string) => inside(main, (instance) => [...instance.ctx.storage.sql.exec("SELECT host_machine AS m FROM sessions WHERE session_id = ?", id)][0]?.m ?? null);
    await inside(main, (instance) => {
      instance.put("machines", JSON.stringify([
        { id: org, n: 1, kind: "main", state: null },
        { id: machine, n: 2, kind: "burst", state: null },
      ]));
      const row = "INSERT INTO sessions (runner_key, session_id, team_id, channel_id, thread_ts, title, created_at, updated_at, status) VALUES (?, ?, 't', 'c', 'ts', 't', 0, 0, ?)";
      instance.ctx.storage.sql.exec(row, "key-new", "cs_000000000000n001", null);
      instance.api.place("cs_000000000000n001");
    });
    // Room on the first machine: it stays there.
    expect(await placed("cs_000000000000n001")).toBeNull();
    await inside(main, (instance) => {
      const row = "INSERT INTO sessions (runner_key, session_id, team_id, channel_id, thread_ts, title, created_at, updated_at, status) VALUES (?, ?, 't', 'c', 'ts', 't', 0, 0, ?)";
      for (let i = 0; i < 6; i += 1) instance.ctx.storage.sql.exec(row, `key-busy-${i}`, `cs_000000000000b00${i}`, "busy");
      instance.ctx.storage.sql.exec(row, "key-up", "cs_000000000000u001", "idle");
      instance.ctx.storage.sql.exec(row, "key-next", "cs_000000000000n002", null);
      instance.api.place("cs_000000000000u001");
      instance.api.place("cs_000000000000n002");
    });
    // The first machine is full: the burst machine takes new work; a runner that is up is not moved.
    expect(await placed("cs_000000000000u001")).toBeNull();
    expect(await placed("cs_000000000000n002")).toBe(machine);
    // Its runner's spec names the machine, which its `runtime.connected` records (step 3b).
    const numbered = (id: string) => inside(main, (instance) => (instance.api as unknown as { machineNumber(id: string): number | undefined }).machineNumber(id));
    expect(await numbered("cs_000000000000n002")).toBe(2);
    expect(await numbered("cs_000000000000u001")).toBe(1);
    // Its frames go there.
    other.frames.length = 0;
    await inside(main, (instance) => instance.send({ t: "connection-granted", sessionKey: "key-next", service: "linear" }));
    await until(() => other.frames, (f) => f.length > 0, "frame");
    expect(other.frames[0]).toMatchObject({ t: "connection-granted", sessionId: "cs_000000000000n002" });
    first.socket.close();
    other.socket.close();
  });

  it("wakes a burst machine only when billing pays for it, and puts one to sleep only once its host captured every thread", async () => {
    const org = "org-extra-7";
    const { machine } = await extra(org);
    const main = await mainOf(org);
    const first = await connect(org);
    await first.next("welcome");
    const other = await connect(machine, {}, ["capture"]);
    await other.next("welcome");
    const woke: string[] = [];
    const slept: string[] = [];
    let admission = { allowed: false, reason: "insufficient_credits", spentUsd: 0 };
    await inside(main, (instance) => {
      instance.put("machines", JSON.stringify([
        { id: org, n: 1, kind: "main", state: null },
        { id: machine, n: 2, kind: "burst", state: null },
      ]));
      instance.actors.org = () => ({ forHost: async () => ({ sessions: [], admins: [], knowledge: null }), machinesSettings: async () => ({ alwaysOn: 0, burst: 2, capUsd: 50 }) });
      instance.actors.computer = (m: string) => ({ wakeMachine: async () => (woke.push(m), true), sleepMachine: async () => (slept.push(m), true) });
    });
    // No billing to ask: no machine wakes.
    await inside(main, (instance) => instance.wantMachine(machine));
    expect(woke).toEqual([]);
    const billing = { checkAdmission: async () => ({}), machinesAdmission: async () => admission };
    await inside(main, (instance) => {
      instance.env = { ...instance.env, OPENCOMPUTER_BILLING: billing };
      instance.ctx.storage.sql.exec("DELETE FROM settings WHERE key LIKE 'machineWanted:%'");
    });
    // No credits: still none.
    await inside(main, (instance) => instance.wantMachine(machine));
    expect(woke).toEqual([]);
    admission = { allowed: true, reason: null as unknown as string, spentUsd: 0 };
    await inside(main, (instance) => instance.ctx.storage.sql.exec("DELETE FROM settings WHERE key LIKE 'machineWanted:%'"));
    await inside(main, (instance) => instance.wantMachine(machine));
    expect(woke).toEqual([machine]);
    // Asked again within two minutes: one wake is enough.
    await inside(main, (instance) => instance.wantMachine(machine));
    expect(woke).toEqual([machine]);

    // Just connected and paid for: it stays awake.
    await inside(main, (instance) => instance.machinesCheck());
    expect(other.frames.some((f) => f.t === "capture")).toBe(false);
    // Billing refuses and nothing runs there: the host is asked to capture.
    admission = { allowed: false, reason: "cap_reached", spentUsd: 50 };
    await inside(main, (instance) => instance.machinesCheck());
    const asked = await other.next("capture");
    // A thread not captured: the machine stays awake, and is not asked again at once.
    other.frames.length = 0;
    other.socket.send(JSON.stringify({ t: "captured", id: asked.id, not: ["alice/t1: not pushed"] }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(slept).toEqual([]);
    await inside(main, (instance) => instance.machinesCheck());
    expect(other.frames.some((f) => f.t === "capture")).toBe(false);
    // Asked later, every thread captured: it sleeps. A stale answer counts for nothing.
    await inside(main, (instance) => instance.ctx.storage.sql.exec("DELETE FROM settings WHERE key LIKE 'captureAsked:%'"));
    await inside(main, (instance) => instance.machinesCheck());
    const again = await other.next("capture");
    other.socket.send(JSON.stringify({ t: "captured", id: asked.id, not: [] }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(slept).toEqual([]);
    other.socket.send(JSON.stringify({ t: "captured", id: again.id, not: [] }));
    await until(() => slept, (s) => s.length > 0, "slept");
    expect(slept).toEqual([machine]);
    first.socket.close();
    other.socket.close();
  });

  it("keeps an always-on machine awake without asking billing for credits, and never asks its host to capture", async () => {
    const org = "org-extra-9";
    const { machine } = await extra(org);
    const main = await mainOf(org);
    const first = await connect(org);
    await first.next("welcome");
    const woke: string[] = [];
    let asked = 0;
    await inside(main, (instance) => {
      instance.put("machines", JSON.stringify([
        { id: org, n: 1, kind: "main", state: null },
        { id: machine, n: 2, kind: "alwaysOn", state: null },
      ]));
      instance.env = { ...instance.env, OPENCOMPUTER_BILLING: { checkAdmission: async () => ({}), machinesAdmission: async () => (asked++, { allowed: false, reason: "insufficient_credits", spentUsd: 0 }) } };
      instance.actors.org = () => ({ forHost: async () => ({ sessions: [], admins: [], knowledge: null }), machinesSettings: async () => ({ alwaysOn: 1, burst: 0, capUsd: 0 }) });
      instance.actors.computer = (m: string) => ({ wakeMachine: async () => (woke.push(m), true), sleepMachine: async () => true });
    });
    // No host: it is woken, with no credits asked; and looked at again.
    await inside(main, (instance) => instance.machinesCheck());
    await until(() => woke, (w) => w.length > 0, "woke");
    expect(woke).toEqual([machine]);
    expect(asked).toBe(0);
    const due = await inside(main, (instance) => [...instance.ctx.storage.sql.exec("SELECT at FROM alarms WHERE purpose = 'machines'")].length);
    expect(due).toBe(1);
    // Up and idle for hours: never asked to capture.
    const other = await connect(machine, {}, ["capture"]);
    await other.next("welcome");
    await inside(main, (instance) => instance.ctx.storage.sql.exec("UPDATE sessions SET updated_at = 0"));
    await inside(main, (instance) => instance.machinesCheck());
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(other.frames.some((f) => f.t === "capture")).toBe(false);
    expect(woke).toEqual([machine]);
    first.socket.close();
    other.socket.close();
  });

  it("reports a burst machine's awake minutes to billing, from the wake to the VM gone, each minute once", async () => {
    const { stub } = await extra("org-extra-10");
    const reports: any[] = [];
    let fail = false;
    let state = "ready";
    await inside(stub, (instance) => {
      instance.ensureComputer = async () => ({ status: 202 });
      instance.lifecycle.row = () => ({ state });
      instance.env = { ...instance.env, OPENCOMPUTER_BILLING: { checkAdmission: async () => ({}), machineUsage: async (_org: string, u: any) => { if (fail) throw new Error("autumn down"); reports.push(u); return { ok: true, minutes: u.toMinute - u.fromMinute, costUsd: 0, remaining: 1 }; } } };
    });
    // An always-on wake counts nothing.
    state = "parked";
    await inside(stub, (instance) => instance.wakeMachine(false));
    expect(await inside(stub, (instance) => instance.setting("machineAwake"))).toBeUndefined();
    // A burst wake opens the period, with a report due in five minutes.
    await inside(stub, (instance) => instance.wakeMachine(true));
    state = "ready";
    const period = JSON.parse((await inside(stub, (instance) => instance.setting("machineAwake"))) as string);
    expect(period.reported).toBe(0);
    const due = await inside(stub, (instance) => [...instance.ctx.storage.sql.exec("SELECT at FROM alarms WHERE purpose = 'machine-minutes'")].length);
    expect(due).toBe(1);
    // 12.5 minutes on: 12 whole minutes.
    const wokeAt = Date.now() - 12.5 * 60_000;
    await inside(stub, (instance) => instance.put("machineAwake", JSON.stringify({ wokeAt, reported: 0 })));
    await inside(stub, (instance) => instance.machineMinutes());
    expect(reports).toEqual([{ machine: expect.stringMatching(/^mc_/), wokeAt, fromMinute: 0, toMinute: 12 }]);
    // Billing down when the VM is gone: the same last report is sent again, and the period ends once it is taken.
    state = "parked";
    fail = true;
    await inside(stub, (instance) => instance.machineMinutes());
    fail = false;
    await inside(stub, (instance) => instance.machineMinutes());
    expect(reports.slice(1)).toEqual([{ machine: expect.stringMatching(/^mc_/), wokeAt, fromMinute: 12, toMinute: 13 }]);
    expect(await inside(stub, (instance) => instance.setting("machineAwake"))).toBeUndefined();
  });

  it("never puts to sleep a machine whose host cannot capture", async () => {
    const org = "org-extra-8";
    const { machine } = await extra(org);
    const main = await mainOf(org);
    const other = await connect(machine);
    await other.next("welcome");
    await inside(main, (instance) => {
      instance.put("machines", JSON.stringify([
        { id: org, n: 1, kind: "main", state: null },
        { id: machine, n: 2, kind: "unused", state: null },
      ]));
      instance.actors.org = () => ({ forHost: async () => ({ sessions: [], admins: [], knowledge: null }), machinesSettings: async () => ({ alwaysOn: 0, burst: 0, capUsd: 50 }) });
    });
    await inside(main, (instance) => instance.machinesCheck());
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(other.frames.some((f) => f.t === "capture")).toBe(false);
    other.socket.close();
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
