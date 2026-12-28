import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { capabilities, PLAN_EXIT_MODES } from "../src/api-objects/capabilities.js";
import { decodeCursor, encodeCursor } from "../src/api-objects/list-cursor.js";
import { CALVIN_CI_PROTOCOL, CALVIN_PROTOCOL_MIN, CALVIN_PROTOCOL_VERSION } from "../src/host-protocol/frames.js";
import fixture from "../../../computer/schema/capabilities.v1.json" with { type: "json" };
import * as calvin from "../../../computer/src/api/list-cursor.js";
import type { CursorKind } from "../../../computer/src/api/list-cursor.js";

/**
 * Work 084 review r2 P2-5: blue serves capabilities over HTTP and checks create/PATCH against its own list;
 * calvin serves its list in `sessions.attached`. Read from calvin's exported list (computer/schema/), so the two stay equal.
 */
describe("capabilities match calvin's", () => {
  it("models, modes and features are calvin's exactly", () => {
    const { models, modes, features } = fixture as unknown as ReturnType<typeof capabilities>;
    // `attachments` is this deployment's own word (whether a store is configured), not calvin's.
    expect(capabilities()).toEqual({ models, modes, features: { ...features, attachments: true } });
  });

  it("plan-exit modes are calvin's, when calvin exports them", () => {
    const exported = (fixture as { planExitModes?: string[] }).planExitModes;
    if (exported) expect([...PLAN_EXIT_MODES]).toEqual(exported);
  });
});

/**
 * Review r2 P2-6: calvin's socket `asks.list`/`subagents.list` mint and read blue's cursor format. calvin's
 * computer/src/api/list-cursor.ts and blue's list-cursor.ts must read each other's cursors.
 */
describe("list cursors match calvin's", () => {
  const cases: Array<[CursorKind, number, string]> = [
    ["t", 1, ""],
    ["t", 42, "completed,failed"],
    ["a", 7, "open"],
    ["a", 9_007_199_254_740_991, "all"],
    ["s", 3, "running"],
    ["s", 120, "all"],
  ];

  it("encode the same text, and each decodes the other's", () => {
    for (const [kind, seq, filter] of cases) {
      const ours = encodeCursor(kind, seq, filter);
      const theirs = calvin.encodeCursor(kind, seq, filter);
      expect(ours).toBe(theirs);
      expect(decodeCursor(kind, theirs, filter)).toBe(seq);
      expect(calvin.decodeCursor(kind, ours, filter)).toBe(seq);
    }
  });

  it("both refuse another list, another filter, or garbage", () => {
    const cursor = encodeCursor("a", 7, "open");
    for (const decode of [decodeCursor, calvin.decodeCursor]) {
      expect(decode("s", cursor, "open")).toBeNull();
      expect(decode("a", cursor, "all")).toBeNull();
      expect(decode("a", "not a cursor!", "open")).toBeNull();
      expect(decode("a", calvin.encodeCursor("a", 7, "open") + "x", "open")).toBeNull();
    }
  });
});

/**
 * Read as text, not imported: protocol.ts brings the whole computer with it, and moving the numbers to a file of
 * their own would change the host-runner wire's hash (computer/src/host/release.ts), which stops every running turn.
 */
describe("the host protocol's numbers against the computer's", () => {
  const calvinNumber = (file: string, name: string): number => {
    const text = readFileSync(fileURLToPath(new URL(`../../../computer/src/${file}`, import.meta.url).href), "utf8");
    return Number(new RegExp(`^export const ${name} = (\\d+);$`, "m").exec(text)?.[1]);
  };

  const host = calvinNumber("protocol.ts", "PROTOCOL_VERSION");

  it("the gateway takes the host's protocol, and may be ahead of it but never behind: a new protocol ships here first", () => {
    expect(host).toBeGreaterThanOrEqual(CALVIN_PROTOCOL_MIN);
    expect(host).toBeLessThanOrEqual(CALVIN_PROTOCOL_VERSION);
  });

  // A host says one number and takes only a welcome that says it (computer/src/host/release.ts `updateOnWelcome`):
  // it has no minimum of its own since 9, and the CI frames, which began at 7, are in every host's protocol.
  it("a host that speaks at all speaks the CI frames", () => {
    expect(host).toBeGreaterThanOrEqual(CALVIN_CI_PROTOCOL);
  });
});
