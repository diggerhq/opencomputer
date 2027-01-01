import { describe, expect, it } from "vitest";

import { type MachineNow, THREADS_PER_MACHINE, spread } from "../src/actors/computer/machine/spread.js";

const m = (id: string | null, n: number, kind: MachineNow["kind"], awake: boolean, busy = 0): MachineNow => ({ id, n, kind, awake, busy });

describe("where a thread's runner starts (work 224, design 036)", () => {
  it("keeps a runner that is up where it is", () => {
    expect(spread([m(null, 1, "main", true, 0), m("mc_a", 2, "burst", true, 5)], "mc_a")).toEqual({ machine: "mc_a" });
  });

  it("goes to the least-loaded awake machine, the first and always-on ones first, ties to the lower number", () => {
    const machines = [m(null, 1, "main", true, 3), m("mc_a", 2, "alwaysOn", true, 1), m("mc_b", 3, "burst", true, 0)];
    expect(spread(machines)).toEqual({ machine: "mc_a" });
    expect(spread([m(null, 1, "main", true, 1), m("mc_a", 2, "alwaysOn", true, 1)])).toEqual({ machine: null });
  });

  it("uses a burst machine only when the steady ones are full", () => {
    const full = THREADS_PER_MACHINE;
    expect(spread([m(null, 1, "main", true, full), m("mc_b", 2, "burst", true, 2)])).toEqual({ machine: "mc_b" });
  });

  it("moves a thread whose machine went to sleep, and never places on an unused machine", () => {
    expect(spread([m(null, 1, "main", true, 2), m("mc_a", 2, "burst", false)], "mc_a")).toEqual({ machine: null });
    expect(spread([m(null, 1, "main", true, THREADS_PER_MACHINE), m("mc_u", 2, "unused", true, 0)])).toEqual({ machine: null });
  });

  it("asks for the next sleeping burst machine when everything awake is full, and places meanwhile on the least loaded", () => {
    const full = THREADS_PER_MACHINE;
    const machines = [m(null, 1, "main", true, full + 1), m("mc_a", 2, "alwaysOn", true, full), m("mc_c", 4, "burst", false), m("mc_b", 3, "burst", false)];
    expect(spread(machines)).toEqual({ machine: "mc_a", wake: "mc_b" });
    expect(spread([m(null, 1, "main", true, full)])).toEqual({ machine: null });
  });

  it("leaves the first machine's wake to it when nothing is awake, and wakes no burst machine for that", () => {
    expect(spread([m(null, 1, "main", false), m("mc_b", 2, "burst", false)])).toEqual({ machine: undefined });
  });
});
