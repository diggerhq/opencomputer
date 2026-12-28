// Why a test: `following` is the one contract every caller of a Computer or a SessionLog will rest on when an
// object moves, and nothing on main refuses yet, so no route exercises it. It holds two things: a call to an
// object that has not moved is the same single call as before, and a refusal leads to one owner or to none.
import { beforeEach, describe, expect, it } from "vitest";
import { following, forgetHints, hintOf, movedRefusal, MOVED_HEADER, refusalOf, UNBOUND } from "../src/object-moved.js";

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
  throw new Error(movedRefusal(to, generation));
};
const unbound: Answer = () => {
  throw new Error(UNBOUND);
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
    await expect(log.read!()).rejects.toThrow(movedRefusal(D, 1));
    expect(calls).toEqual(["A.read", "b.read", "A.read", "b.read"]);
    const loop = world({ [A]: moved(B, 1), [B]: moved(C, 2), [C]: moved(D, 3), [D]: moved(B, 4) });
    await expect(loop.log.read!()).rejects.toThrow(/object_moved/);
    expect(loop.calls.length).toBeLessThanOrEqual(7);
  });

  it("follows a host's dial by the header of its 409, and returns any other 409 as it is", async () => {
    const other = new Response("busy", { status: 409 });
    const { calls, log } = world({
      [A]: (method) => (method === "plain" ? other : new Response(null, { status: 409, headers: { [MOVED_HEADER]: movedRefusal(B, 1) } })),
      [B]: () => new Response("welcome"),
    });
    expect(await ((await log.fetch!()) as Response).text()).toBe("welcome");
    expect(calls).toEqual(["A.fetch", "b.fetch"]);
    forgetHints();
    expect(await log.plain!()).toBe(other);
  });

  it("reads only an error that is the refusal", () => {
    expect(refusalOf(new Error(`Error: ${movedRefusal(B, 3)}`))).toEqual({ kind: "moved", to: B, generation: 3 });
    expect(refusalOf(new Error(UNBOUND))).toEqual({ kind: "unbound" });
    expect(refusalOf(new Error(`session said: ${movedRefusal(B, 3)}`))).toBeNull();
    expect(refusalOf(new Error(`${movedRefusal(B, 3)} and more`))).toBeNull();
    expect(refusalOf(new Error("object_moved:1:short"))).toBeNull();
  });
});
