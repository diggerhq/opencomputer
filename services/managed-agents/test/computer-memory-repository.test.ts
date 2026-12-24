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
import { memoryRepository, memoryRepositoryCredential, threadMirrorCredential } from "../src/edge/memory-repository.js";
import { threadMirrorRepoId } from "../src/templates/code-storage.js";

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

  it("keeps one memory per organization, created on first ask", async () => {
    const db = migratedDb();
    await expect(memoryRepository(env(db), "acct")).resolves.toBeNull();
    const org = await memoryRepositoryCredential(env(db), { accountId: "acct", userId: "computer" });
    expect(org).toMatchObject({ remoteUrl: "https://acme.code.storage/memory-acct.git", username: "t" });
    await memoryRepositoryCredential(env(db), { accountId: "acct", userId: "computer" });
    expect(codeStorage.ensureAutomationRepository).toHaveBeenCalledTimes(1);
    // Seeded, so hosts can branch session worktrees from main at once.
    expect(codeStorage.ensureAutomationRepository).toHaveBeenCalledWith(
      expect.objectContaining({ repoId: "memory-acct", seed: expect.objectContaining({ path: "MEMORY.md" }) }),
    );

    expect(codeStorage.repositoryGitCredential).toHaveBeenLastCalledWith(
      expect.objectContaining({ repoId: "memory-acct", write: true, ttlSeconds: 3600 }),
    );

    await expect(memoryRepository(env(db), "acct")).resolves.toBe("memory-acct");
    await expect(memoryRepository(env(db), "other")).resolves.toBeNull();
  });

  it("refuses when Code.Storage is not configured, without creating a repository", async () => {
    const db = migratedDb();
    await expect(memoryRepositoryCredential(env(db, false), { accountId: "acct", userId: "computer" })).rejects.toThrow(
      /not configured/,
    );
    expect(codeStorage.ensureAutomationRepository).not.toHaveBeenCalled();
  });
});

describe("thread mirrors (work 183)", () => {
  beforeEach(() => vi.clearAllMocks());

  it("names one mirror per organization and repository, readable and unique", async () => {
    const id = await threadMirrorRepoId("acct_1", "Acme/Widgets.git");
    expect(id).toMatch(/^threads-acct_1-acme-widgets-[0-9a-f]{12}$/);
    await expect(threadMirrorRepoId("acct_1", "acme/widgets")).resolves.toBe(id);
    await expect(threadMirrorRepoId("acct_2", "acme/widgets")).resolves.not.toBe(id);
    expect(await threadMirrorRepoId("acct_1", "acme/a.b")).not.toBe(await threadMirrorRepoId("acct_1", "acme/a-b"));
    await expect(threadMirrorRepoId("acct_1", "widgets")).rejects.toThrow("Not an owner/name repository");
    await expect(threadMirrorRepoId("acct_1", "acme/x y")).rejects.toThrow("Not an owner/name repository");
  });

  it("creates the mirror unseeded and hands out a one-hour push credential for it", async () => {
    const credential = await threadMirrorCredential(env(migratedDb()), { accountId: "acct", fullName: "acme/widgets" });
    const repoId = await threadMirrorRepoId("acct", "acme/widgets");
    expect(credential).toMatchObject({ remoteUrl: `https://acme.code.storage/${repoId}.git`, username: "t" });
    expect(codeStorage.ensureAutomationRepository).toHaveBeenCalledWith({ repoId, configuration: expect.anything() });
    expect(codeStorage.repositoryGitCredential).toHaveBeenLastCalledWith(expect.objectContaining({ repoId, write: true, ttlSeconds: 3600 }));
  });

  it("refuses when Code.Storage is not configured", async () => {
    await expect(threadMirrorCredential(env(migratedDb(), false), { accountId: "acct", fullName: "acme/widgets" })).rejects.toThrow(/not configured/);
    expect(codeStorage.ensureAutomationRepository).not.toHaveBeenCalled();
  });
});
