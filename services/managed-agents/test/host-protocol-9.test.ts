import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { codexHome } from "../../../computer/src/codex-home.js";
import { storageNames } from "../src/actors/computer/session-drain.js";
import { only9, specs, toGateway, toHost } from "./fixtures/host-protocol-9.js";

const frames = [...[...Object.values(toHost), ...Object.values(toGateway)].flat().map((pair) => pair.nine), ...Object.values(only9).flat()];

/** The computer's own, from its text: importing clones.ts brings the whole computer into this package's typecheck. */
function safeKey(key: string): string {
  const text = readFileSync(fileURLToPath(new URL("../../../computer/src/workspaces/clones.ts", import.meta.url).href), "utf8");
  const body = /^export function safeKey\(key: string\) \{\n([^}]+)\n\}$/m.exec(text)?.[1];
  if (!body) throw new Error("safeKey is no longer where this test reads it");
  return new Function("key", body)(key) as string;
}

/** Every value under a field named `name`, however deep. */
function valuesOf(name: string, value: unknown): unknown[] {
  if (Array.isArray(value)) return value.flatMap((v) => valuesOf(name, v));
  if (!value || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([k, v]) => [...(k === name ? [v] : []), ...valuesOf(name, v)]);
}

describe("protocol 9's fixtures", () => {
  it("name files as the computer does today, so a session keeps its workspace and its Codex home", () => {
    for (const { eight, nine } of Object.values(specs)) expect(nine.storage).toEqual({ dir: safeKey(eight.key), codexName: codexHome("", eight.key) });
    // What a row is given, for every shape a key has had, and some it should not have.
    for (const key of [...Object.values(specs).map(({ eight }) => eight.key), "T1:D9:1791000000.1", "cs_8h3j6n2w7x4y9z5b", "cs_00000000000000000000000001", "--a__b--", "é:1"]) {
      expect(storageNames(key), key).toEqual({ dir: safeKey(key), codexName: codexHome("", key) });
    }
    for (const key of ["", "::"]) expect(storageNames(key), key).toBeUndefined();
  });

  it("name a session by its id alone, and the same one inside a frame as outside", () => {
    for (const whole of frames) {
      // What a person or a tool wrote may use any word: only what the protocol says is held to it.
      const frame = Object.fromEntries(Object.entries(whole).filter(([k]) => !["params", "input", "req"].includes(k))) as { t: string };
      for (const old of ["sessionKey", "from", "kind", "slackUserId", "forkPath"]) {
        if (frame.t === "token" && old === "kind") continue; // what the token is for
        expect(valuesOf(old, frame), `${frame.t}: ${old}`).toEqual([]);
      }
      if (frame.t !== "hello") expect(new Set(valuesOf("sessionId", frame)).size, frame.t).toBeLessThanOrEqual(1);
    }
  });
});
