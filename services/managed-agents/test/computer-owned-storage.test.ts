import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ComputerDurableObject } from "../src/actors/computer/durable-object.js";
import { admit, OwnerChanged, Ownership, ownershipOf } from "../src/actors/computer/owned-storage.js";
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
});
