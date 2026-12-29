// Why a test: `following` is the one contract every caller of a Computer or a SessionLog will rest on when an
// object moves, and nothing on main refuses yet, so no route exercises it. It holds two things: a call to an
// object that has not moved is the same single call as before, and a refusal leads to one owner or to none.
import { beforeEach, describe, expect, it } from "vitest";
import { following, forgetHints, hintOf, movedRefusal, MOVED_HEADER, OWNER_HEADER, refused, refusalOf, UNBOUND } from "../src/object-moved.js";

const A = "org_1";
const [B, C, D] = ["b", "c", "d"].map((letter) => letter.repeat(64)) as [string, string, string];
type Answer = (method: string, args: unknown[]) => unknown;

/** Objects by name or id; each answers a call or throws. `calls` is every call made, in order. */
function world(objects: Record<string, Answer>) {
  const calls: string[] = [];
  const stub = (at: string) =>
    new Proxy({}, { get: (_, method: string) => async (...args: unknown[]) => (calls.push(`${at === A ? "A" : at[0]}.${method}`), objects[at]!(method, args)) });
  return { calls, log: following<Record<string, (...args: unknown[]) => Promise<unknown>>>("log", A, () => stub(A) as never, (id) => stub(id) as never) };
}
const moved = (to: string, generation: number): Answer => () => {
  return refused("log", A, movedRefusal(to, generation));
};
const unbound: Answer = () => {
  return refused("log", A, UNBOUND);
};
const serves: Answer = (method, args) => `${method}:${args.join(",")}`;

beforeEach(forgetHints);

describe("a stub that follows a move", () => {
  it("calls an object that has not moved once, by name, and passes its answer and its errors through", async () => {
    const boom = new Error(`quoted: ${movedRefusal(B, 1)}`);
    const { calls, log } = world({ [A]: (method, args) => (method === "fails" ? Promise.reject(boom) : serves(method, args)) });
    expect(await log.append!(1, 2)).toBe("append:1,2");
    await expect(log.fails!()).rejects.toBe(boom);
    expect(calls).toEqual(["A.append", "A.fails"]);
    expect(hintOf("log", A)).toBeUndefined();
  });

  it("follows a refusal to the object named, and goes straight there afterwards", async () => {
    const { calls, log } = world({ [A]: moved(B, 1), [B]: serves });
    expect(await log.append!(1)).toBe("append:1");
    expect(await log.read!()).toBe("read:");
    expect(calls).toEqual(["A.append", "b.append", "b.read"]);
  });

  it("reaches the last owner from the name, from a stale hint, and never goes back a generation", async () => {
    const { calls, log } = world({ [A]: moved(B, 1), [B]: moved(C, 2), [C]: serves });
    expect(await log.read!()).toBe("read:");
    expect(calls).toEqual(["A.read", "b.read", "c.read"]);
    expect(hintOf("log", A)).toEqual({ to: C, generation: 2 });
    calls.length = 0;
    expect(await log.read!()).toBe("read:");
    expect(calls).toEqual(["c.read"]);
  });

  it("uses the newer hint when a first move's reply arrives after a second move", async () => {
    let release!: (reply: unknown) => void;
    const delayed = new Promise((resolve) => { release = resolve; });
    const objects = { [A]: (() => delayed) as Answer, [C]: serves };
    const { calls, log } = world(objects);
    const pending = log.append!(1);
    expect(calls).toEqual(["A.append"]);
    objects[A] = moved(C, 2);
    expect(await log.read!()).toBe("read:");
    release(refused("log", A, movedRefusal(B, 1)));
    expect(await pending).toBe("append:1");
    expect(calls).toEqual(["A.append", "A.read", "c.read", "c.append"]);
    expect(hintOf("log", A)).toEqual({ to: C, generation: 2 });
  });

  it("never chooses between conflicting destinations at the same generation", async () => {
    let release!: (reply: unknown) => void;
    const delayed = new Promise((resolve) => { release = resolve; });
    const { calls, log } = world({ [A]: (method) => method === "append" ? delayed : refused("log", A, movedRefusal(C, 1)), [C]: serves });
    const pending = log.append!(1);
    await log.read!();
    release(refused("log", A, movedRefusal(B, 1)));
    await expect(pending).rejects.toThrow(movedRefusal(B, 1));
    expect(calls).toEqual(["A.append", "A.read", "c.read"]);
    expect(hintOf("log", A)).toEqual({ to: C, generation: 1 });
  });

  it("starts the named call immediately and resolves in one wrapper microtask", async () => {
    const { calls, log } = world({ [A]: serves });
    const order: string[] = [];
    const done = log.read!().then(() => order.push("read"));
    expect(calls).toEqual(["A.read"]);
    await Promise.resolve();
    order.push("first");
    await Promise.resolve();
    order.push("second");
    await done;
    expect(order).toEqual(["first", "read", "second"]);
    expect(calls).toEqual(["A.read"]);
  });

  it("asks the name again when a hint leads to an object that owns nothing", async () => {
    const objects: Record<string, Answer> = { [A]: moved(B, 1), [B]: serves, [C]: serves };
    const { calls, log } = world(objects);
    await log.read!();
    objects[B] = unbound; // B was emptied, or its move cancelled; the name has since been told of C
    objects[A] = moved(C, 2);
    calls.length = 0;
    expect(await log.read!()).toBe("read:");
    expect(calls).toEqual(["b.read", "A.read", "c.read"]);
    expect(hintOf("log", A)).toEqual({ to: C, generation: 2 });
  });

  it("gives up, with the refusal, when pointers do not go forward: no owner is guessed", async () => {
    const { calls, log } = world({ [A]: moved(B, 2), [B]: moved(D, 1), [D]: serves });
    await expect(log.read!()).rejects.toThrow(movedRefusal(B, 2));
    expect(calls).toEqual(["A.read", "b.read", "A.read"]);
    const loop = world({ [A]: moved(B, 1), [B]: moved(C, 2), [C]: moved(D, 3), [D]: moved(B, 4) });
    await expect(loop.log.read!()).rejects.toMatchObject({ name: "ObjectMoveInvariantError" });
    expect(loop.calls).toEqual(["A.read", "b.read", "c.read", "d.read", "A.read"]);
  });

  it.each(["read", "fetch"])("allows four forwards but reports a fifth as an invariant violation for %s", async (method) => {
    const ids = [A, B, C, D, "e".repeat(64), "f".repeat(64)];
    const chain: Record<string, Answer> = {};
    const { calls, log } = world(chain);
    for (const [i, id] of ids.slice(0, 5).entries()) {
      const code = movedRefusal(ids[i + 1]!, i + 1);
      chain[id] = () => method === "fetch"
        ? new Response(null, { status: 409, headers: { [MOVED_HEADER]: code, [OWNER_HEADER]: `log:${A}` } })
        : refused("log", A, code);
    }
    await expect(log[method]!()).rejects.toMatchObject({
      name: "ObjectMoveInvariantError",
      message: "Object move exceeded 4 forwards",
    });
    const path = ["A", "b", "c", "d", "e"].map((id) => `${id}.${method}`);
    expect(calls).toEqual(path);
    forgetHints();
    calls.length = 0;
    chain[ids[4]!] = serves;
    expect(await log[method]!()).toBe(`${method}:`);
    expect(calls).toEqual(path);
  });

  it("follows a host's dial by the header of its 409, and returns any other 409 as it is", async () => {
    const other = new Response("busy", { status: 409 });
    const { calls, log } = world({
      [A]: (method) => (method === "plain" ? other : new Response(null, { status: 409, headers: { [MOVED_HEADER]: movedRefusal(B, 1), [OWNER_HEADER]: `log:${A}` } })),
      [B]: () => new Response("welcome"),
    });
    expect(await ((await log.fetch!()) as Response).text()).toBe("welcome");
    expect(calls).toEqual(["A.fetch", "b.fetch"]);
    forgetHints();
    expect(await log.plain!()).toBe(other);
  });

  it("accepts only canonical generations and ids", () => {
    const code = movedRefusal(B, 3);
    expect(refusalOf(code)).toEqual({ kind: "moved", to: B, generation: 3 });
    expect(refusalOf(UNBOUND)).toEqual({ kind: "unbound" });
    for (const text of [`Error: ${code}`, `${code} `, `${code}\n`, movedRefusal(B, 0), `object_moved:01:${B}`, "object_moved:1:short"]) {
      expect(refusalOf(text)).toBeNull();
    }
  });

  it("rejects another owner's control result and ignores an unbound 409 header", async () => {
    const code = movedRefusal(B, 2);
    const response = new Response(null, { status: 409, headers: { [MOVED_HEADER]: code } });
    const { calls, log } = world({ [A]: (method) => method === "fetch" ? response : refused("log", "other", code), [B]: serves });
    await expect(log.append!()).rejects.toThrow("invalid object refusal");
    expect(await log.fetch!()).toBe(response);
    expect(calls).toEqual(["A.append", "A.fetch"]);
  });

  it("does not lower the generation when a stale hint returns to the name", async () => {
    const objects: Record<string, Answer> = { [A]: moved(B, 4), [B]: serves, [C]: serves };
    const { calls, log } = world(objects);
    await log.read!();
    objects[B] = unbound;
    objects[A] = moved(C, 3);
    await expect(log.read!()).rejects.toThrow(movedRefusal(C, 3));
    expect(calls).toEqual(["A.read", "b.read", "b.read", "A.read"]);
  });
});

it("keeps a single stub for ordered calls to the named object", async () => {
  let stubs = 0;
  const log = following("log", A, () => ({ read: async () => stubs, seq: ++stubs }), () => { throw Error("unexpected"); });
  expect(await Promise.all([log.read(), log.read()])).toEqual([1, 1]);
  expect(stubs).toBe(1);
});

it("never replays an application error even when its entire message matches", async () => {
  const boom = new Error(movedRefusal(B, 1));
  const { log, calls } = world({ [A]: () => { throw boom; }, [B]: serves });
  await expect(log.append!()).rejects.toBe(boom);
  expect(calls).toEqual(["A.append"]);
  expect(hintOf("log", A)).toBeUndefined();
});
