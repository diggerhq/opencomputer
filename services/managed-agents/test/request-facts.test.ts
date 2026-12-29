import { afterEach, describe, expect, it, vi } from "vitest";

import { computerOf, orgOf, logOf, liveOf } from "../src/actors/addresses.js";
import type { ComputerEdgeEnv } from "../src/actors/computer/config.js";
import type { ComputerApiStub } from "../src/http/api/dispatch.js";
import { forgetHints, movedRefusal, refused } from "../src/object-moved.js";
import { timedActors, type RequestFacts } from "../src/http/api/request-facts.js";

/** A handler calls an actor and says nothing of time: the bindings it is given count it. */

let now = 0;
const facts = (): RequestFacts => ({ op: "get", doMs: 0, logMs: 0 });
/** An actor whose every call takes `ms` of the made-up clock, once `run` moves it. */
const calls: { at: number; end: () => void }[] = [];
const takes = (ms: number, end: "resolve" | "reject" = "resolve") =>
  new Promise((resolve, reject) => calls.push({ at: now + ms, end: () => (end === "resolve" ? resolve("ok") : reject(new Error("down"))) }));
async function run() {
  while (calls.length) {
    calls.sort((a, b) => a.at - b.at);
    const next = calls.shift()!;
    now = next.at;
    next.end();
    await Promise.resolve();
  }
}
const namespace = (stub: object) => ({ getByName: () => stub });
const timed = (env: object, f: RequestFacts, computer: object = {}) => timedActors(env as ComputerEdgeEnv, computer as ComputerApiStub, f);

describe("timedActors", () => {
  afterEach(() => vi.restoreAllMocks());

  it("counts the log's calls apart from the others', and a failed call too", async () => {
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const f = facts();
    const { env, computer } = timed({ ORGS: namespace({ getSession: () => takes(30, "reject") }), SESSION_LOG: namespace({ events: () => takes(7) }) }, f, { computerApi: () => takes(5) });
    const org = (orgOf(env, "o") as unknown as { getSession(): Promise<unknown> }).getSession();
    const failed = expect(org).rejects.toThrow("down");
    await run();
    await failed;
    const read = (logOf(env, "cs_1") as unknown as { events(): Promise<unknown> }).events();
    await run();
    expect(await read).toBe("ok");
    const asked = (computer as unknown as { computerApi(): Promise<unknown> }).computerApi();
    await run();
    await asked;
    expect(f).toMatchObject({ doMs: 35, logMs: 7 });
  });

  it.each(["log", "computer"] as const)("times both hops to a moved %s and preserves placement", async (kind) => {
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const f = facts();
    const name = kind === "log" ? "cs_moved" : "org_moved";
    const id = "b".repeat(64);
    const parsed = { id };
    const binding = {
      getByName: vi.fn(() => ({
        async read() {
          await Promise.resolve();
          now += 3;
          return refused(kind, name, movedRefusal(id, 1));
        },
      })),
      idFromString: vi.fn(() => parsed),
      get: vi.fn(() => ({
        async read() {
          await Promise.resolve();
          now += 7;
          return "ok";
        },
      })),
    };
    const { env } = timed({ AZURE_COMPUTER_REGION: "eastus", COMPUTERS: binding, SESSION_LOG: binding }, f);
    const resolve = () => (kind === "log" ? logOf(env, name) : computerOf(env, name)) as unknown as { read(): Promise<string> };
    try {
      expect(await resolve().read()).toBe("ok");
      expect(binding.idFromString).toHaveBeenCalledWith(id);
      expect(binding.get.mock.calls).toEqual([kind === "log" ? [parsed] : [parsed, { locationHint: "enam" }]]);
      expect(f).toMatchObject(kind === "log" ? { logMs: 10, doMs: 0 } : { logMs: 0, doMs: 10 });
      expect(await resolve().read()).toBe("ok");
      expect(f[kind === "log" ? "logMs" : "doMs"]).toBe(17);
    } finally {
      forgetHints();
    }
  });

  it("counts calls that overlap once", async () => {
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const f = facts();
    const { env } = timed({ ORGS: namespace({ getSession: (ms: number) => takes(ms) }) }, f);
    const org = orgOf(env, "o") as unknown as { getSession(ms: number): Promise<unknown> };
    const all = Promise.all([org.getSession(10), org.getSession(40), org.getSession(25)]);
    await run();
    await all;
    expect(f.doMs).toBe(40);
  });

  it("hands a location hint on to the namespace: a Computer first reached inside a request is made beside the hosts", () => {
    const asked: unknown[][] = [];
    const { env } = timed({ AZURE_COMPUTER_REGION: "eastus", COMPUTERS: { getByName: (...args: unknown[]) => (asked.push(args), {}) }, ORGS: { getByName: (...args: unknown[]) => (asked.push(args), {}) } }, facts());
    computerOf(env, "machine-2");
    orgOf(env, "o");
    expect(asked).toEqual([["machine-2", { locationHint: "enam" }], ["o"]]);
  });

  it("leaves LIVE, and a binding the deployment lacks, as they are", () => {
    const live = {};
    const { env } = timed({ LIVE: namespace(live) }, facts());
    expect(liveOf(env, "o")).toBe(live);
    expect(env.CI_QUEUE).toBeUndefined();
  });
});
