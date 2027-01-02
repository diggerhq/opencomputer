import { describe, expect, it } from "vitest";
import { BURST_IDLE_MS, extraParking, TRIAL_RECHECK_MS } from "../src/actors/computer/machine/parking.js";

const now = 10_000_000;
const base = { kind: "burst" as const, state: "ready", hostConnected: true, busySessions: 0, lastActivityAt: now, now };

describe("extra machines sleep (work 224)", () => {
  it("an always-on machine never sleeps", () => {
    expect(extraParking({ ...base, kind: "alwaysOn", lastActivityAt: 0, refused: true })).toEqual({ capture: false, recheckAt: now + BURST_IDLE_MS });
  });
  it("a burst machine captures after 15 idle minutes, not before", () => {
    expect(extraParking({ ...base, lastActivityAt: now - BURST_IDLE_MS + 1000 })).toEqual({ capture: false, recheckAt: now + 1000 });
    expect(extraParking({ ...base, lastActivityAt: now - BURST_IDLE_MS })).toEqual({ capture: true, recheckAt: null });
  });
  it("a busy machine stays awake, even refused, until its turns end", () => {
    expect(extraParking({ ...base, busySessions: 1, lastActivityAt: 0 })).toEqual({ capture: false, recheckAt: now + BURST_IDLE_MS });
    expect(extraParking({ ...base, busySessions: 1, refused: true })).toEqual({ capture: false, recheckAt: now + TRIAL_RECHECK_MS });
  });
  it("refused minutes, or a machine past the counts, sleep as soon as idle", () => {
    expect(extraParking({ ...base, refused: true })).toEqual({ capture: true, recheckAt: null });
    expect(extraParking({ ...base, kind: "unused" })).toEqual({ capture: true, recheckAt: null });
  });
  it("without its host nothing can be captured, so nothing sleeps", () => {
    expect(extraParking({ ...base, hostConnected: false, lastActivityAt: 0, refused: true })).toEqual({ capture: false, recheckAt: now + BURST_IDLE_MS });
  });
  it("only a ready machine is considered", () => {
    expect(extraParking({ ...base, state: "parked", lastActivityAt: 0 })).toEqual({ capture: false, recheckAt: null });
  });
});
