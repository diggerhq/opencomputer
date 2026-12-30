import { describe, expect, it } from "vitest";
import { createAPIKeyWithHash, type APIKeyEnv } from "./api_keys";

function fakeEnv(): { env: APIKeyEnv; runs: unknown[][] } {
  const runs: unknown[][] = [];
  const db = {
    prepare: () => ({
      bind: (...args: unknown[]) => ({
        run: async () => {
          runs.push(args);
          return {};
        },
      }),
    }),
  };
  return { env: { OPENCOMPUTER_DB: db } as unknown as APIKeyEnv, runs };
}

const base = { orgID: "org-x", userID: "user-x", name: "k" };

describe("createAPIKeyWithHash scopes (work 095)", () => {
  it("refuses an empty list or a wildcard, which would read as everything", async () => {
    const { env, runs } = fakeEnv();
    for (const scopes of [[], ["*"], ["sandbox:*"], ["sessions:read", "*"], ["a,b"], [""]]) {
      await expect(createAPIKeyWithHash(env, { ...base, scopes })).rejects.toThrow("explicit list");
    }
    expect(runs).toHaveLength(0);
  });
});
