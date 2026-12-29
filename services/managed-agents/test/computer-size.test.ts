import { env, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ComputerDurableObject } from "../src/actors/computer/durable-object.js";
import { HOST_DIAL_MS } from "../src/actors/computer/durable-object.js";
import { hostToken } from "../src/actors/computer/host-link/host-token.js";
import { connectAPlan } from "./plan-connected.js";

/**
 * The computer follows its usage plan's size (work 052, 2026-10-13):
 * only the $200 plan ("max") gets COMPUTER_MAX_SIZE, Pro and free the
 * default. A running computer only grows, when ready, connected and idle;
 * it shrinks at its next wake; an unknown usage plan resizes nothing. While
 * it resizes, Slack messages wait and the thread is told once.
 */

const ORIGIN = "https://managedagents.test";
const KEY = "test-computer-host-token-key";
const SMALL = "Standard_D2as_v7";
const BIG = "Standard_D8as_v7";

type Stub = DurableObjectStub<ComputerDurableObject>;
type UsagePlan = "base" | "pro" | "max" | null | undefined;
const computers = () => (env as unknown as { COMPUTERS: DurableObjectNamespace<ComputerDurableObject> }).COMPUTERS;
const inside = <T,>(stub: Stub, fn: (instance: any, state: DurableObjectState) => T) => runInDurableObject(stub, fn as never) as Promise<T>;
const row = (stub: Stub) => inside(stub, (instance) => instance.lifecycle.row() as { state: string; size: string } | undefined);
const alarms = (stub: Stub) => inside(stub, (_instance, state) => [...state.storage.sql.exec<{ purpose: string }>("SELECT purpose FROM alarms")].map((r) => r.purpose));

/** The organization's billing answer, and the big size configured; the plan cache is dropped so it is asked again. */
async function billing(stub: Stub, usagePlan: UsagePlan, paid = usagePlan === "max" || usagePlan === "pro") {
  await inside(stub, (instance) => {
    instance.env.COMPUTER_MAX_SIZE = BIG;
    instance.env.OPENCOMPUTER_BILLING = {
      checkAdmission: async () => ({
        allowed: true,
        isHalted: false,
        haltedAt: null,
        reason: null,
        paid,
        modelAccess: "full",
        ...(usagePlan === undefined ? {} : { usagePlan }),
      }),
    };
    instance.remove("planCheckedAt", "plan", "usagePlan");
  });
}

afterEach(async () => {
  // Durable Objects share the test Worker's env: leave it as it was.
  await inside(computers().getByName("org_size_reset"), (instance) => {
    delete instance.env.COMPUTER_MAX_SIZE;
    delete instance.env.OPENCOMPUTER_BILLING;
  });
});

async function runAlarms(stub: Stub, times = 1) {
  for (let i = 0; i < times; i += 1) {
    await inside(stub, (_instance, state) => state.storage.sql.exec("UPDATE alarms SET at = 0"));
    await runDurableObjectAlarm(stub);
  }
}

async function settle(stub: Stub, until: string) {
  for (let i = 0; i < 30 && (await row(stub))?.state !== until; i += 1) await runAlarms(stub);
  expect((await row(stub))?.state).toBe(until);
}

function nextMessage(socket: WebSocket, type: string): Promise<any> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no ${type} frame`)), 5000);
    const listener = (event: MessageEvent) => {
      const frame = JSON.parse(String(event.data));
      if (frame.t !== type) return;
      clearTimeout(timer);
      socket.removeEventListener("message", listener);
      resolve(frame);
    };
    socket.addEventListener("message", listener);
  });
}

async function connectHost(org: string, sessions: Array<{ key: string; status: string }> = []): Promise<WebSocket> {
  const upgraded = await SELF.fetch(`${ORIGIN}/v1/computer/host?organizationId=${org}`, {
    headers: { upgrade: "websocket", authorization: `Bearer ${await hostToken(KEY, org)}` },
  });
  const socket = upgraded.webSocket!;
  socket.accept();
  const welcomed = nextMessage(socket, "welcome");
  socket.send(JSON.stringify({ t: "hello", protocol: 6, hostId: org, version: "test", sessions }));
  await welcomed;
  return socket;
}

/** A ready computer on the default size (created while the organization was on Pro). */
async function readySmall(org: string): Promise<Stub> {
  const stub = computers().getByName(org);
  await billing(stub, "pro");
  expect(await stub.ensureComputer(org)).toEqual({ status: 202 });
  await settle(stub, "ready");
  expect((await row(stub))?.size).toBe(SMALL);
  return stub;
}

describe("the alarm", () => {
  it("is armed for now when a stored time is zero, instead of failing the caller", async () => {
    // The platform refuses an alarm time of zero or less. A row that says so is due: it must run, not throw.
    const stub = computers().get(computers().idFromName("org_alarm_zero"));
    const armed = await inside(stub, async (instance, state) => {
      await state.storage.setAlarm(Date.now() + 60_000);
      state.storage.sql.exec("INSERT INTO alarms (purpose, at) VALUES ('lifecycle', 0) ON CONFLICT(purpose) DO UPDATE SET at = 0");
      await instance.armAlarm();
      return (await state.storage.getAlarm())! - Date.now();
    });
    expect(armed).toBeLessThan(1000);
  });
});

describe("a start is bounded by the host's dial", () => {
  it("rebuilds the VM of a ready machine whose host never dialed, once, then reports the waiting entries", async () => {
    const stub = await readySmall("org_never_dialed");
    const late = () => inside(stub, (instance) => instance.put("hostAwaitedAt", String(Date.now() - HOST_DIAL_MS - 1)));
    await inside(stub, (instance) => {
      instance.api.owe("cs_00000000000000000000000001", { at: Date.now() + 3_600_000 });
      instance.failedWakes = 0;
      instance.api.wakeFailed = async () => void (instance.failedWakes += 1);
    });
    // Within the bound nothing happens, however often the alarm runs.
    await runAlarms(stub, 2);
    expect((await row(stub))?.state).toBe("ready");
    // Past it: the VM goes and comes back, for the session that waits.
    await late();
    await runAlarms(stub);
    expect((await row(stub))?.state).toBe("parking");
    await settle(stub, "ready");
    expect(await inside(stub, (instance) => [instance.lifecycle.row().wakes, instance.failedWakes])).toEqual([1, 0]);
    // No dial again: the entries are reported and the machine stays parked until a drain wakes it.
    await runAlarms(stub);
    await late();
    await runAlarms(stub);
    await settle(stub, "parked");
    expect(await inside(stub, (instance) => instance.failedWakes)).toBe(1);
    // A host that dials ends the wait.
    expect(await stub.ensureComputer("org_never_dialed")).toEqual({ status: 202 });
    await settle(stub, "ready");
    const socket = await connectHost("org_never_dialed");
    await late();
    await runAlarms(stub, 2);
    expect((await row(stub))?.state).toBe("ready");
    socket.close();
  });
});

describe("an open turn while the host is away", () => {
  it("is left alone while the machine stands, and recovered once the machine is torn down", async () => {
    const ORG = "org_turn_host_away";
    const stub = await readySmall(ORG);
    const socket = await connectHost(ORG);
    await inside(stub, (instance, state) => {
      state.storage.sql.exec(
        "INSERT INTO sessions (runner_key, team_id, channel_id, thread_ts, owner_id, title, status, created_at, updated_at, session_id, active_turn_id) VALUES ('T0AWAY:CAWAY:1.1', 'T0AWAY', 'CAWAY', '1.1', 'U1', 't', 'busy', 0, 0, 'cs_00000000000000a1', 'tn_4m8q2x7c1v9b')",
      );
      instance.lost = [];
      instance.api.recover = async (row: { sessionId: string }) => {
        instance.lost.push(row.sessionId);
        state.storage.sql.exec("UPDATE sessions SET active_turn_id = NULL WHERE session_id = ?", row.sessionId);
      };
    });
    socket.close();
    await vi.waitFor(async () => expect(await inside(stub, (instance) => instance.socket() === undefined)).toBe(true));
    await inside(stub, (instance) => instance.webSocketClose(undefined, 1006));
    expect(await alarms(stub)).not.toContain("recover");
    // The bound on its return runs from the close, whatever an earlier absence left behind.
    expect(await alarms(stub)).toContain("dial");
    expect(Number(await inside(stub, (instance) => instance.setting("hostAwaitedAt")))).toBeGreaterThan(Date.now() - 60_000);
    await runAlarms(stub, 2);
    expect(await inside(stub, (instance) => instance.lost)).toEqual([]);
    // It never comes back: the bound on a missing host parks the machine, and the turn goes with it.
    await inside(stub, (instance) => instance.put("hostAwaitedAt", String(Date.now() - HOST_DIAL_MS - 1)));
    await runAlarms(stub);
    await settle(stub, "parked");
    await runAlarms(stub);
    expect(await inside(stub, (instance) => instance.lost)).toEqual(["cs_00000000000000a1"]);
  });
});

describe("an open turn when the host drops while its machine is waking", () => {
  it("is left alone until the machine is ready, then ends with the bound on a missing host", async () => {
    const ORG = "org_turn_host_waking";
    const stub = await readySmall(ORG);
    await inside(stub, (instance) => instance.lifecycle.park());
    await settle(stub, "parked");
    await inside(stub, (instance) => instance.lifecycle.wake());
    expect((await row(stub))?.state).toBe("waking");
    // The new VM's host is up before the gateway has seen the VM ready.
    const socket = await connectHost(ORG);
    await inside(stub, (instance, state) => {
      state.storage.sql.exec(
        "INSERT INTO sessions (runner_key, team_id, channel_id, thread_ts, owner_id, title, status, created_at, updated_at, session_id, active_turn_id) VALUES ('T0WAKE:CWAKE:1.1', 'T0WAKE', 'CWAKE', '1.1', 'U1', 't', 'busy', 0, 0, 'cs_00000000000000b1', 'tn_1')",
      );
      instance.lost = [];
      instance.api.recover = async (row: { sessionId: string }) => {
        instance.lost.push(row.sessionId);
        state.storage.sql.exec("UPDATE sessions SET active_turn_id = NULL WHERE session_id = ?", row.sessionId);
      };
    });
    socket.close();
    await vi.waitFor(async () => expect(await inside(stub, (instance) => instance.socket() === undefined)).toBe(true));
    await inside(stub, (instance) => instance.webSocketClose(undefined, 1006));
    expect((await row(stub))?.state).toBe("waking");
    expect(await alarms(stub)).not.toContain("recover");
    await settle(stub, "ready");
    await runAlarms(stub, 2);
    expect(await inside(stub, (instance) => instance.lost)).toEqual([]);
    // Ready with no host: the bound runs, and the turn goes when it parks the machine.
    expect(await alarms(stub)).toContain("dial");
    await inside(stub, (instance) => instance.put("hostAwaitedAt", String(Date.now() - HOST_DIAL_MS - 1)));
    await runAlarms(stub);
    await settle(stub, "parked");
    await runAlarms(stub);
    expect(await inside(stub, (instance) => instance.lost)).toEqual(["cs_00000000000000b1"]);
  });
});

describe("computer size follows the usage plan", () => {
  it("creates a max organization's computer on the big size, and Pro's on the default", async () => {
    const max = computers().getByName("org_size_new_max");
    await billing(max, "max");
    await max.ensureComputer("org_size_new_max");
    expect((await row(max))?.size).toBe(BIG);
    const pro = computers().getByName("org_size_new_pro");
    await billing(pro, "pro");
    await pro.ensureComputer("org_size_new_pro");
    expect((await row(pro))?.size).toBe(SMALL);
  });

  it("grows a computer whose organization moved to max once it is connected and idle", async () => {
    const ORG = "org_size_up";
    const stub = await readySmall(ORG);
    const socket = await connectHost(ORG);

    // Not before the host is free: a working session holds the resize.
    await inside(stub, (_instance, state) =>
      state.storage.sql.exec(
        "INSERT INTO sessions (runner_key, team_id, channel_id, thread_ts, owner_id, title, status, created_at, updated_at, session_id) VALUES ('T0SIZE:CSIZE:1.1', 'T0SIZE', 'CSIZE', '1.1', 'U1', 't', 'busy', 0, 0, 'cs_00000000000000s1')",
      ),
    );
    await billing(stub, "max");
    await runAlarms(stub);
    expect(await row(stub)).toMatchObject({ state: "ready", size: SMALL });
    expect(await alarms(stub)).toContain("size");

    // Idle: it resizes (the VM restarts on the big size).
    await inside(stub, (_instance, state) => state.storage.sql.exec("UPDATE sessions SET status = 'idle'"));
    await runAlarms(stub);
    expect(await row(stub)).toMatchObject({ state: "resizing", size: BIG });
    expect((await stub.overview(ORG)).computer).toMatchObject({ state: "ready", vcpus: 8, memoryGiB: 32 });

    await settle(stub, "ready");
    expect((await row(stub))?.size).toBe(BIG);
    socket.close();
  });

  it("looks at a resize as soon as the restarted host says hello, not at the next poll", async () => {
    const ORG = "org_size_hello";
    const stub = await readySmall(ORG);
    const first = await connectHost(ORG);
    await billing(stub, "max");
    await runAlarms(stub);
    expect(await row(stub)).toMatchObject({ state: "resizing", size: BIG });
    // The resize's own look is a poll away; the VM restarts and its host says hello again.
    await inside(stub, (_instance, state) => state.storage.sql.exec("UPDATE alarms SET at = ? WHERE purpose = 'lifecycle'", Date.now() + 15_000));
    first.close();
    const before = Date.now();
    const second = await connectHost(ORG);
    const lifecycleAt = await inside(stub, (_instance, state) => [...state.storage.sql.exec<{ at: number }>("SELECT at FROM alarms WHERE purpose = 'lifecycle'")][0]?.at);
    // Looked at already (the alarm may have run and finished it), or due now.
    if (lifecycleAt !== undefined) expect(lifecycleAt).toBeLessThanOrEqual(Date.now());
    for (let i = 0; i < 20 && (await row(stub))?.state !== "ready"; i += 1) {
      await runDurableObjectAlarm(stub);
    }
    expect(await row(stub)).toMatchObject({ state: "ready", size: BIG });
    expect(Date.now() - before).toBeLessThan(15_000);
    second.close();
  });

  it("never resizes on an unknown usage plan, and never shrinks a running computer", async () => {
    const ORG = "org_size_unknown";
    const stub = await readySmall(ORG);
    const socket = await connectHost(ORG);
    // A billing service that predates usagePlan, though it says paid.
    await billing(stub, undefined, true);
    await runAlarms(stub, 2);
    expect(await row(stub)).toMatchObject({ state: "ready", size: SMALL });
    // Billing unreachable.
    await inside(stub, (instance) => {
      instance.env.OPENCOMPUTER_BILLING = { checkAdmission: async () => Promise.reject(new Error("down")) };
      instance.remove("planCheckedAt");
    });
    await runAlarms(stub, 2);
    expect(await row(stub)).toMatchObject({ state: "ready", size: SMALL });
    socket.close();

    const big = computers().getByName("org_size_down");
    await billing(big, "max");
    await big.ensureComputer("org_size_down");
    await settle(big, "ready");
    const bigSocket = await connectHost("org_size_down");
    await billing(big, "pro");
    await runAlarms(big, 2);
    expect(await row(big)).toMatchObject({ state: "ready", size: BIG });
    bigSocket.close();
  });

  it("wakes a parked computer on its plan's size: a downsize happens on wake only", async () => {
    const ORG = "org_size_wake";
    const stub = computers().getByName(ORG);
    await billing(stub, "max");
    await stub.ensureComputer(ORG);
    await settle(stub, "ready");
    expect((await row(stub))?.size).toBe(BIG);

    // Down to free: it keeps the big size while running, then parks.
    await billing(stub, "base", false);
    expect(await inside(stub, (instance) => instance.lifecycle.park() as Promise<boolean>)).toBe(true);
    await settle(stub, "parked");
    expect((await row(stub))?.size).toBe(BIG);

    // A trial with no Claude or ChatGPT plan connected stays parked (2026-12-01).
    expect(await stub.ensureComputer(ORG)).toMatchObject({ status: 402 });
    expect((await row(stub))?.state).toBe("parked");
    await inside(stub, (_instance, state) => connectAPlan(state.storage.sql));

    // Woken (POST /v1/computer's path), a plan connected: the VM comes back on the default size.
    expect(await stub.ensureComputer(ORG)).toEqual({ status: 202 });
    expect((await row(stub))?.state).toBe("waking");
    await settle(stub, "ready");
    expect((await row(stub))?.size).toBe(SMALL);
    const vm = await (env as unknown as { RUNTIMES: Fetcher }).RUNTIMES.fetch("https://blue-platform/v1/computers/arm", {
      method: "POST",
      body: JSON.stringify({ op: "get", organizationId: ORG, prefix: "oc-org-size-wake", kind: "vm" }),
    });
    expect(((await vm.json()) as { resource: { vmSize: string } }).resource.vmSize).toBe(SMALL);

    // Unknown plan on a wake: it keeps the size it had.
    await inside(stub, (instance) => {
      instance.env.OPENCOMPUTER_BILLING = undefined;
      instance.remove("planCheckedAt");
    });
    expect(await inside(stub, (instance) => instance.lifecycle.park() as Promise<boolean>)).toBe(true);
    await settle(stub, "parked");
    await stub.ensureComputer(ORG);
    expect((await row(stub))?.size).toBe(SMALL);
  });
});

describe("leftovers from an older deploy do not hold the computer busy", () => {
  const leftoverDispatch = (stub: Stub) =>
    inside(stub, (_instance, state) =>
      state.storage.sql.exec(
        "INSERT INTO dispatches (id, runner_key, payload, state, created_at, updated_at) VALUES ('d_left', 'T0L:CL:1.1', '{}', 'pending', 0, 0)",
      ),
    );

  it("parks an idle free computer with a leftover pending dispatch row", async () => {
    const ORG = "org_left_dispatch_park";
    const stub = await readySmall(ORG);
    const socket = await connectHost(ORG);
    await leftoverDispatch(stub);
    await billing(stub, "base", false);
    await inside(stub, async (instance) => {
      instance.put("lastActivityAt", "0");
      await instance.idleCheck();
    });
    expect((await row(stub))?.state).toBe("parking");
    socket.close();
  });

  it("grows a max computer with a leftover pending dispatch row", async () => {
    const ORG = "org_left_dispatch_size";
    const stub = await readySmall(ORG);
    const socket = await connectHost(ORG);
    await leftoverDispatch(stub);
    await billing(stub, "max");
    await runAlarms(stub);
    expect(await row(stub)).toMatchObject({ state: "resizing", size: BIG });
    socket.close();
  });

  it("clears a subagents count on hello for a session the host no longer reports", async () => {
    const ORG = "org_left_subagents";
    const stub = await readySmall(ORG);
    await inside(stub, (_instance, state) =>
      state.storage.sql.exec(
        "INSERT INTO sessions (runner_key, team_id, channel_id, thread_ts, owner_id, title, status, subagents, created_at, updated_at, session_id) VALUES ('T0SUB:CSUB:1.1', 'T0SUB', 'CSUB', '1.1', 'U1', 't', 'idle', 2, 0, 0, 'cs_00000000000000s2')",
      ),
    );
    const socket = await connectHost(ORG);
    expect(await inside(stub, (instance) => instance.workload())).toEqual({ busySessions: 0 });
    expect(await inside(stub, (_instance, state) => [...state.storage.sql.exec<{ subagents: number }>("SELECT subagents FROM sessions")][0]?.subagents)).toBe(0);
    socket.close();
  });
});
