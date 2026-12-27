import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { codexHome } from "../../../computer/src/codex-home.js";
import { specs, toGateway, toHost } from "./fixtures/host-protocol-9.js";

const frames = [...Object.values(toHost), ...Object.values(toGateway)].flat().map((pair) => pair.nine);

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
  });

  it("name a session by its id alone, and the same one inside a frame as outside", () => {
    for (const frame of frames) {
      for (const old of ["sessionKey", "from", "kind", "slackUserId", "forkPath"]) {
        if (frame.t === "token" && old === "kind") continue; // what the token is for
        expect(valuesOf(old, frame), `${frame.t}: ${old}`).toEqual([]);
      }
      if (frame.t !== "hello") expect(new Set(valuesOf("sessionId", frame)).size, frame.t).toBeLessThanOrEqual(1);
    }
  });
});
