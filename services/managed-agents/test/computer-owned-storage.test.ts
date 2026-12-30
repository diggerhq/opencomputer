import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ComputerDurableObject } from "../src/actors/computer/durable-object.js";
import { admit, NotOwner, OwnerChanged, Ownership, ownershipOf } from "../src/actors/computer/owned-storage.js";
import { linkSlack } from "./fixtures/computer-link.js";

/**
 * The Computer's one storage path (design 029, the move; owned-storage.ts): work is checked against
 * the owner generation it was admitted under, whichever way it reaches storage. The generation never
 * changes in the product yet, so these tests change it by hand.
 */

type Stub = DurableObjectStub<ComputerDurableObject>;
const computers = () => (env as unknown as { COMPUTERS: DurableObjectNamespace<ComputerDurableObject> }).COMPUTERS;
const inside = <T,>(stub: Stub, fn: (instance: any, state: DurableObjectState) => T) => runInDurableObject(stub, fn as never) as Promise<T>;
const knowledge = (raw: DurableObjectState) => raw.storage.sql.exec("SELECT value FROM settings WHERE key = 'knowledge'").toArray()[0]?.value;

async function computer(org: string): Promise<Stub> {
  const stub = computers().getByName(org);
  await linkSlack(stub, org, { teamId: `T${org}`, teamName: "Owned", botUserId: "UBOT", botToken: "xoxb-owned-token" });
  return stub;
}

describe("the Computer's storage is owned", () => {
  const strict = Ownership.strict;
  afterEach(() => {
    Ownership.strict = strict;
    vi.restoreAllMocks();
  });

  it("refuses every path to storage for work admitted before the owner changed, and serves work admitted after", async () => {
    const stub = await computer("own-paths");
    await inside(stub, async (instance, raw) => {
      const owner = ownershipOf(instance.ctx)!;
      const paths: [string, () => unknown][] = [
        ["a statement of the class", () => instance.ctx.storage.sql.exec("UPDATE settings SET value = 'x' WHERE key = 'knowledge'")],
        ["a read of the class", () => instance.ctx.storage.sql.exec("SELECT 1")],
        ["a statement of the shared actor modules (sqlOf)", () => instance.store.exec("SELECT 1")],
        ["a transaction of the shared actor modules", () => instance.store.transaction(() => undefined)],
        ["a transaction", () => instance.ctx.storage.transactionSync(() => undefined)],
        ["the alarm, set", () => instance.ctx.storage.setAlarm(Date.now() + 60_000)],
        ["the alarm, cleared", () => instance.ctx.storage.deleteAlarm()],
        ["a key write", () => instance.ctx.storage.put("k", 1)],
        ["a method of the class called by that work", () => instance.put("knowledge", "stale")],
      ];
      const alarmBefore = await raw.storage.getAlarm();
      await admit(owner, async () => {
        for (const [, call] of paths.slice(1, 4)) call();
        owner.generation += 1;
        // The work has waited outside the object, and so has a timer it set.
        await new Promise((resolve) => setTimeout(resolve, 5));
        for (const [what, call] of paths) expect(call, what).toThrow(OwnerChanged);
        await new Promise<void>((resolve) => setTimeout(() => (expect(paths[0]![1], "from a timer").toThrow(OwnerChanged), resolve()), 1));
      });
      expect(knowledge(raw)).not.toBe("stale");
      expect(knowledge(raw)).not.toBe("x");
      expect(await raw.storage.getAlarm()).toBe(alarmBefore);
      expect(await raw.storage.get("k")).toBeUndefined();
      // A call that enters now is admitted under the new generation.
      instance.put("knowledge", "fresh");
      expect(knowledge(raw)).toBe("fresh");
      expect(owner.unadmitted).toBe(0);
    });
  });

  it("captures the generation when a call enters the object: one that waited on Org across a change does not write", async () => {
    const stub = await computer("own-entry");
    let change = true;
    await inside(stub, (instance) => {
      instance.actors.org = () => ({
        forHost: async () => {
          if (change) ownershipOf(instance.ctx)!.generation += 1;
          return { knowledge: "acme/knowledge", sessions: [], admins: [] };
        },
      });
    });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await inside(stub, async (instance) => {
      await expect(instance.changed("org")).rejects.toThrow(OwnerChanged);
    });
    expect(await inside(stub, (_, raw) => knowledge(raw))).not.toBe("acme/knowledge");
    change = false;
    await inside(stub, (instance) => {
      instance.refreshDefinition = async () => undefined;
    });
    await stub.changed("org");
    expect(await inside(stub, (_, raw) => knowledge(raw))).toBe("acme/knowledge");
    expect(await inside(stub, (instance) => ownershipOf(instance.ctx)!.unadmitted)).toBe(0);
  });

  it("counts a storage call that no admitted call led to, and says the first one", async () => {
    const stub = await computer("own-unadmitted");
    Ownership.strict = false;
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    await inside(stub, (instance) => {
      const owner = ownershipOf(instance.ctx)!;
      // This callback runs inside the object but entered through none of its methods.
      instance.ctx.storage.sql.exec("SELECT 1");
      instance.ctx.storage.sql.exec("SELECT 1");
      expect(owner.unadmitted).toBe(2);
      Ownership.strict = true;
      expect(() => instance.ctx.storage.sql.exec("SELECT 1")).toThrow(/outside any admitted call/);
    });
    const said = log.mock.calls.map(([line]) => JSON.parse(String(line))).filter((line) => line.event === "computer.write_unadmitted");
    expect(said).toEqual([{ level: "warn", event: "computer.write_unadmitted", call: "sql.exec", from: expect.any(String) }]);
  });
  /** What an instance started now would read where it wraps its state: the stored row, with a deadline already past resolved. */
  const restarted = (raw: DurableObjectState, now?: number) => {
    const read = new Ownership(raw.storage);
    if (now !== undefined) read.now = () => now;
    read.enter(true);
    return { state: read.state, generation: read.generation, attempt: read.attempt, deadline: read.deadline, target: read.target };
  };

  it("stores the owner state one generation on with what the change writes, lets the changing work go on, and stops all other", async () => {
    const stub = await computer("own-turn");
    await inside(stub, async (instance, raw) => {
      const owner = ownershipOf(instance.ctx)!;
      expect(restarted(raw)).toEqual({ state: "owner", generation: 0, attempt: null, deadline: null, target: null });
      // A change whose own writes fail stores nothing: neither the writes, nor the state, nor the generation.
      expect(() => admit(owner, () => owner.turn("handing", { attempt: "a0", deadline: Date.now() + 60_000 }, () => {
        instance.put("knowledge", "half");
        throw new Error("the release could not be written");
      }))).toThrow("the release could not be written");
      expect([knowledge(raw), owner.state, owner.generation, restarted(raw).generation]).toEqual([undefined, "owner", 0, 0]);

      const deadline = Date.now() + 60_000;
      admit(owner, () => {
        expect(owner.turn("handing", { attempt: "a1", deadline, target: "t1" }, () => instance.put("knowledge", "released"))).toBe(1);
        // The work that changed the owner is the mover's: it goes on under the generation it stored.
        instance.ctx.storage.sql.exec("SELECT 1");
      });
      expect(knowledge(raw)).toBe("released");
      expect(restarted(raw)).toEqual({ state: "handing", generation: 1, attempt: "a1", deadline, target: "t1" });
      // Back to the owner by hand, as the deadline would: generation 2.
      admit(owner, () => owner.turn("owner"));
      expect(restarted(raw)).toEqual({ state: "owner", generation: 2, attempt: null, deadline: null, target: null });
      expect(() => admit(owner, () => owner.turn("handing", { attempt: "a2" }))).toThrow("handing needs a deadline");
      expect(() => admit(owner, () => owner.turn("owner", { attempt: "a2" }))).toThrow("takes no handoff");
    });
  });

  it("serves no call from outside while handing, is the owner again on the first entry after the deadline, and stays forwarded for good", async () => {
    const stub = await computer("own-states");
    await inside(stub, async (instance, raw) => {
      const owner = ownershipOf(instance.ctx)!;
      const deadline = Date.now() + 60_000;
      // Work let in before the release, still waiting when the object is the owner again: the case a state alone would let write.
      let resume!: () => void;
      const suspended = admit(owner, async () => {
        await new Promise<void>((resolve) => (resume = resolve));
        instance.put("knowledge", "read before the release");
      });
      admit(owner, () => owner.turn("handing", { attempt: "a1", deadline, target: "t1" }));

      expect(() => instance.put("knowledge", "during")).toThrow(NotOwner);
      // The alarm does not run and does not throw (the platform would retry a throw); the due rows wait for whoever owns next.
      const alarm = vi.spyOn(console, "log");
      expect(instance.alarm()).toBeUndefined();
      expect(alarm).not.toHaveBeenCalled();
      // A storage call with no admission is refused outright while the object is not the owner.
      expect(() => instance.ctx.storage.sql.exec("SELECT 1")).toThrow(NotOwner);
      expect(restarted(raw).state).toBe("handing");
      // An instance started after the deadline is the owner before its first statement.
      expect(restarted(raw, deadline)).toMatchObject({ state: "owner", generation: 2 });
      raw.storage.sql.exec("UPDATE owner SET state = 'handing', generation = 1, attempt = 'a1', deadline = ?, target = 't1'", deadline);

      // The deadline passes with no alarm: the next call from outside resolves it and is served.
      owner.now = () => deadline;
      instance.put("knowledge", "after");
      expect(knowledge(raw)).toBe("after");
      expect(restarted(raw)).toEqual({ state: "owner", generation: 2, attempt: null, deadline: null, target: null });
      resume();
      await expect(suspended).rejects.toBeInstanceOf(OwnerChanged);
      expect(knowledge(raw)).toBe("after");

      admit(owner, () => {
        owner.turn("handing", { attempt: "a2", deadline: deadline + 60_000, target: "t2" });
        owner.turn("forwarded", { attempt: "a2", target: "t2" });
      });
      owner.now = () => deadline + 3_600_000;
      expect(() => instance.put("knowledge", "late")).toThrow(NotOwner);
      expect(instance.alarm()).toBeUndefined();
      expect(restarted(raw, deadline + 3_600_000)).toEqual({ state: "forwarded", generation: 4, attempt: "a2", deadline: null, target: "t2" });
      expect(knowledge(raw)).toBe("after");
      // Left as the owner, so the fixture that clears objects after the test can.
      raw.storage.sql.exec("DELETE FROM owner");
      Object.assign(owner, { state: "owner", generation: 0, attempt: null, deadline: null, target: null });
    });
  });
});
