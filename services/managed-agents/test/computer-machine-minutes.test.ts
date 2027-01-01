// Work 224 step 6: a burst machine's awake minutes (machine/minutes.ts), as the pure rule and as its Computer reports them.
import { describe, expect, it } from "vitest";
import { asleep, minutesDue } from "../src/actors/computer/machine/minutes.js";

const MIN = 60_000;

describe("a burst machine's awake minutes", () => {
  it("counts whole minutes while awake, rounds the last part up once gone, and bills a wake at least a minute", () => {
    expect(minutesDue({ wokeAt: 0, reported: 0 }, 30_000, false)).toEqual({ toMinute: null });
    expect(minutesDue({ wokeAt: 0, reported: 0 }, 5.5 * MIN, false)).toEqual({ toMinute: 5 });
    expect(minutesDue({ wokeAt: 0, reported: 5 }, 5.9 * MIN, false)).toEqual({ toMinute: null });
    expect(minutesDue({ wokeAt: 0, reported: 5 }, 5.1 * MIN, true)).toEqual({ toMinute: 6 });
    expect(minutesDue({ wokeAt: 0, reported: 0 }, 1_000, true)).toEqual({ toMinute: 1 });
    expect(minutesDue({ wokeAt: 0, reported: 6 }, 5.1 * MIN, true)).toEqual({ toMinute: null });
  });

  it("counts waking and parking as awake; only a VM gone ends the period", () => {
    for (const state of ["provisioning", "waking", "ready", "resizing", "parking"] as const) expect(asleep(state)).toBe(false);
    for (const state of [undefined, "parked", "failed", "deleting", "deleted", "transferred"] as const) expect(asleep(state)).toBe(true);
  });
});
