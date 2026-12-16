import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it, vi } from "vitest";

const codeStorage = vi.hoisted(() => ({
  ensureAutomationRepository: vi.fn(async () => {}),
  repositoryGitCredential: vi.fn(async (input: { repoId: string }) => ({
    remoteUrl: `https://acme.code.storage/${input.repoId}.git`,
    username: "t",
    password: "jwt",
    expiresAt: "2026-10-16T02:00:00.000Z",
  })),
}));
vi.mock("../src/templates/code-storage.js", async (actual) => ({
  ...(await actual<typeof import("../src/templates/code-storage.js")>()),
  ...codeStorage,
}));

import type { AutomationRepositoryEnv } from "../src/edge/automation-repository.js";
import { memoryRepository, memoryRepositoryCredential } from "../src/edge/memory-repository.js";

const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "../migrations");

function migratedDb(): D1Database {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(join(MIGRATIONS, "0013_memory_repositories.sql"), "utf8"));
  return {
    prepare: (sql: string) => ({
      bind: (...bindings: unknown[]) => {
        const statement = db.prepare(sql);
        return {
          run: () => ({ meta: { changes: Number(statement.run(...(bindings as never[])).changes) } }),
          first: <T>() => (statement.get(...(bindings as never[])) as T) ?? null,
        };
      },
    }),
  } as unknown as D1Database;
}

function env(db: D1Database, configured = true): AutomationRepositoryEnv {
  return {
    SERVERLESS_AGENTS_DB: db,
    ...(configured ? { CODE_STORAGE_ORG: "acme", PIERRE_PRIVATE_KEY: "key" } : {}),
  } as unknown as AutomationRepositoryEnv;
}

describe("memory repositories", () => {
  beforeEach(() => vi.clearAllMocks());

  it("keeps one organization memory and one per person, each created on first ask", async () => {
    const db = migratedDb();
    await expect(memoryRepository(env(db), { accountId: "acct" })).resolves.toBeNull();
    const org = await memoryRepositoryCredential(env(db), { accountId: "acct", userId: "computer" });
    expect(org).toMatchObject({ remoteUrl: "https://acme.code.storage/memory-acct.git", username: "t" });
    await memoryRepositoryCredential(env(db), { accountId: "acct", userId: "computer" });
    expect(codeStorage.ensureAutomationRepository).toHaveBeenCalledTimes(1);

    const alice = await memoryRepositoryCredential(env(db), { accountId: "acct", owner: "U0ALICE", userId: "computer" });
    expect(alice.remoteUrl).toBe("https://acme.code.storage/user-memory-acct--u0alice.git");
    expect(codeStorage.ensureAutomationRepository).toHaveBeenCalledTimes(2);
    expect(codeStorage.repositoryGitCredential).toHaveBeenLastCalledWith(
      expect.objectContaining({ repoId: "user-memory-acct--u0alice", write: true, ttlSeconds: 3600 }),
    );

    await expect(memoryRepository(env(db), { accountId: "acct" })).resolves.toBe("memory-acct");
    await expect(memoryRepository(env(db), { accountId: "acct", owner: "U0ALICE" })).resolves.toBe(
      "user-memory-acct--u0alice",
    );
    await expect(memoryRepository(env(db), { accountId: "acct", owner: "U0BOB" })).resolves.toBeNull();
    await expect(memoryRepository(env(db), { accountId: "other" })).resolves.toBeNull();
  });

  it("refuses when Code.Storage is not configured, without creating a repository", async () => {
    const db = migratedDb();
    await expect(memoryRepositoryCredential(env(db, false), { accountId: "acct", userId: "computer" })).rejects.toThrow(
      /not configured/,
    );
    expect(codeStorage.ensureAutomationRepository).not.toHaveBeenCalled();
  });
});
