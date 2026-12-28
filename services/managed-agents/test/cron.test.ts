import { describe, expect, it } from "vitest";
import { cronProblem, nextSlot } from "../src/cron.js";

const next = (cron: string, timezone: string, after: string) => nextSlot(cron, timezone, new Date(after))?.toISOString() ?? null;

describe("cronProblem", () => {
  it("takes five fields and a timezone that exists", () => {
    expect(cronProblem("0 9 * * 1-5", "Europe/London")).toBeNull();
    expect(cronProblem("0 0 9 * * 1-5", "Europe/London")).toBe("cron");
    expect(cronProblem("@daily", "Europe/London")).toBe("cron");
    expect(cronProblem("61 9 * * *", "Europe/London")).toBe("cron");
    expect(cronProblem("0 9 * * *", "Mars/Olympus")).toBe("timezone");
    expect(cronProblem("0 9 * * *", "")).toBe("timezone");
  });
});

describe("nextSlot", () => {
  it("is strictly after the instant given, in the timezone's wall clock", () => {
    expect(next("0 9 * * *", "Europe/London", "2027-01-04T09:00:00Z")).toBe("2027-01-05T09:00:00.000Z");
    expect(next("0 9 * * *", "Europe/London", "2027-07-05T00:00:00Z")).toBe("2027-07-05T08:00:00.000Z");
  });

  it("runs a local time the clocks skip at the shifted time", () => {
    // London, 28 March 2027: 01:00 becomes 02:00.
    expect(next("30 1 * * *", "Europe/London", "2027-03-27T12:00:00Z")).toBe("2027-03-28T01:30:00.000Z");
  });

  it("runs a local time that occurs twice once", () => {
    // London, 31 October 2027: 02:00 goes back to 01:00.
    const first = next("30 1 * * *", "Europe/London", "2027-10-30T12:00:00Z")!;
    expect(first.slice(0, 10)).toBe("2027-10-31");
    expect(next("30 1 * * *", "Europe/London", first)).toBe("2027-11-01T01:30:00.000Z");
  });

  it("is null when the expression names no instant again", () => {
    expect(next("0 0 30 2 *", "UTC", "2027-01-01T00:00:00Z")).toBeNull();
  });
});
