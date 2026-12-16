/**
 * Memory repositories: the Code.Storage repository holding what an
 * organization's computer sessions learn, in the Agent Memory Repo format
 * (https://cognition.com/agent-memory-repo). One per organization, shared by
 * every session: each clones it, reads MEMORY.md and pushes after each edit;
 * the organization's Dreaming automation merges and prunes it. Facts about
 * one person go in its people/ directory, visible to the whole organization.
 * It is created on the first credential asked for.
 */
import { ensureAutomationRepository, memoryRepoId, repositoryGitCredential } from "../templates/code-storage.js";
import type { AutomationRepositoryCredential, AutomationRepositoryEnv } from "./automation-repository.js";
import { codeStorageConfigurationFromEnv } from "./template-service.js";

/** As long as the computer's OpenComputer key. */
const CREDENTIAL_TTL_SECONDS = 60 * 60;

/** The organization's memory repository, or null before anything asked for one. */
export async function memoryRepository(
  env: Pick<AutomationRepositoryEnv, "SERVERLESS_AGENTS_DB">,
  accountId: string,
): Promise<string | null> {
  const row = await env.SERVERLESS_AGENTS_DB.prepare("SELECT repo_id FROM memory_repositories WHERE account_id = ?")
    .bind(accountId)
    .first<{ repo_id: string }>();
  return row?.repo_id ?? null;
}

/**
 * A one-hour read-write git credential for the organization's memory
 * repository, creating it on first ask. `userId` is who asked first: a user,
 * or `computer` for the organization's computer.
 */
export async function memoryRepositoryCredential(
  env: AutomationRepositoryEnv,
  input: { accountId: string; userId: string },
): Promise<AutomationRepositoryCredential> {
  const configuration = codeStorageConfigurationFromEnv(env);
  if (!configuration) throw new Error("Memory repositories are not configured on this gateway");
  let repoId = await memoryRepository(env, input.accountId);
  if (!repoId) {
    repoId = memoryRepoId(input.accountId);
    await ensureAutomationRepository({ repoId, configuration });
    await env.SERVERLESS_AGENTS_DB.prepare(
      `INSERT INTO memory_repositories (account_id, repo_id, created_by, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(account_id) DO NOTHING`,
    )
      .bind(input.accountId, repoId, input.userId, new Date().toISOString())
      .run();
  }
  return repositoryGitCredential({ repoId, configuration, write: true, ttlSeconds: CREDENTIAL_TTL_SECONDS });
}
