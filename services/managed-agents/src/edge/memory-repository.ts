/**
 * Memory repositories: Code.Storage repositories holding what an
 * organization's computer sessions learn, in the Agent Memory Repo format
 * (https://cognition.com/agent-memory-repo). Two scopes: the organization's
 * (owner ''), shared by every session, and one per person (owner: their Slack
 * user id), handed only to sessions they own. Every session clones them,
 * reads MEMORY.md and pushes after each edit; the organization's Dreaming
 * automation merges and prunes them. A repository is created on the first
 * credential asked for.
 */
import { ensureAutomationRepository, memoryRepoId, repositoryGitCredential } from "../templates/code-storage.js";
import type { AutomationRepositoryCredential, AutomationRepositoryEnv } from "./automation-repository.js";
import { codeStorageConfigurationFromEnv } from "./template-service.js";

/** As long as the computer's OpenComputer key. */
const CREDENTIAL_TTL_SECONDS = 60 * 60;

/** A memory repository: the organization's (no `owner`) or one person's. */
export interface MemoryScope {
  accountId: string;
  owner?: string;
}

/** The scope's memory repository, or null before anything asked for one. */
export async function memoryRepository(
  env: Pick<AutomationRepositoryEnv, "SERVERLESS_AGENTS_DB">,
  scope: MemoryScope,
): Promise<string | null> {
  const row = await env.SERVERLESS_AGENTS_DB.prepare(
    "SELECT repo_id FROM memory_repositories WHERE account_id = ? AND owner = ?",
  )
    .bind(scope.accountId, scope.owner ?? "")
    .first<{ repo_id: string }>();
  return row?.repo_id ?? null;
}

/**
 * A one-hour read-write git credential for a memory repository, creating it on
 * first ask. `userId` is who asked first: a user, or `computer` for the
 * organization's computer.
 */
export async function memoryRepositoryCredential(
  env: AutomationRepositoryEnv,
  input: MemoryScope & { userId: string },
): Promise<AutomationRepositoryCredential> {
  const configuration = codeStorageConfigurationFromEnv(env);
  if (!configuration) throw new Error("Memory repositories are not configured on this gateway");
  let repoId = await memoryRepository(env, input);
  if (!repoId) {
    repoId = memoryRepoId(input.accountId, input.owner);
    await ensureAutomationRepository({ repoId, configuration });
    await env.SERVERLESS_AGENTS_DB.prepare(
      `INSERT INTO memory_repositories (account_id, owner, repo_id, created_by, created_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(account_id, owner) DO NOTHING`,
    )
      .bind(input.accountId, input.owner ?? "", repoId, input.userId, new Date().toISOString())
      .run();
  }
  return repositoryGitCredential({ repoId, configuration, write: true, ttlSeconds: CREDENTIAL_TTL_SECONDS });
}
