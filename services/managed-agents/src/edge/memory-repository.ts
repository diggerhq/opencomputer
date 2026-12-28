/**
 * Memory repositories: the Code.Storage repository holding what an
 * organization's computer sessions learn, in the Agent Memory Repo format
 * (https://cognition.com/agent-memory-repo). One per organization, shared by
 * every session: each clones it, reads MEMORY.md and pushes after each edit;
 * the organization's Dreaming automation merges and prunes it. Facts about
 * one person go in its people/ directory, visible to the whole organization.
 * It is created on the first credential asked for.
 */
import { ensureAutomationRepository, memoryRepoId, threadMirrorRepoId, repositoryGitCredential, type RepositorySeed } from "../templates/code-storage.js";
import type { AutomationRepositoryCredential, AutomationRepositoryEnv } from "./automation-repository.js";
import { codeStorageConfigurationFromEnv } from "./template-service.js";

/** As long as the computer's OpenComputer key. */
const CREDENTIAL_TTL_SECONDS = 60 * 60;

/** The first MEMORY.md of a new memory repository: the format, no entries. */
export const MEMORY_SEED: RepositorySeed = {
  path: "MEMORY.md",
  message: "Start memory",
  contents: `# Memory

What this organization's sessions learned that helps the next one. Agents read this file at the start of every session and keep it short: an index of one-line entries, with details in linked files. Facts about one person (preferences, role, projects) go in \`people/<name>.md\`; everyone in the organization can read them.

Entry format: \`- <fact> [source: <session or person>; added: YYYY-MM-DD]\`, linking other files as \`[[path/to/file.md]]\`. Never write secrets.

## Entries
`,
};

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
    await ensureAutomationRepository({ repoId, configuration, seed: MEMORY_SEED });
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

/** The mirror recorded for `fullName` (owner/name), or null before anything asked for it. */
export async function threadMirror(
  env: Pick<AutomationRepositoryEnv, "SERVERLESS_AGENTS_DB">,
  accountId: string,
  fullName: string,
): Promise<string | null> {
  const row = await env.SERVERLESS_AGENTS_DB.prepare("SELECT repo_id FROM thread_mirrors WHERE account_id = ? AND full_name = ?")
    .bind(accountId, mirrorKey(fullName))
    .first<{ repo_id: string }>();
  return row?.repo_id ?? null;
}

const mirrorKey = (fullName: string) => fullName.toLowerCase().replace(/\.git$/, "");

/**
 * A one-hour read-write git credential for the organization's private mirror
 * of `fullName` (work 183), creating and recording it on first ask: where the
 * computer pushes each thread's snapshot after every turn, under
 * `refs/threads/…`. Only the host's helper containers get it, never a session,
 * since the mirror holds every thread's unfinished work in that repository.
 * A mirror's name is looked up once recorded, never derived again.
 */
export async function threadMirrorCredential(
  env: AutomationRepositoryEnv,
  input: { accountId: string; fullName: string },
): Promise<AutomationRepositoryCredential> {
  const configuration = codeStorageConfigurationFromEnv(env);
  if (!configuration) throw new Error("Thread mirrors are not configured on this gateway");
  let repoId = await threadMirror(env, input.accountId, input.fullName);
  if (!repoId) {
    repoId = await threadMirrorRepoId(input.accountId, input.fullName);
    await ensureAutomationRepository({ repoId, configuration });
    await env.SERVERLESS_AGENTS_DB.prepare(
      `INSERT INTO thread_mirrors (account_id, full_name, repo_id, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(account_id, full_name) DO NOTHING`,
    )
      .bind(input.accountId, mirrorKey(input.fullName), repoId, new Date().toISOString())
      .run();
    // Two first asks at once: the one recorded first names it.
    repoId = (await threadMirror(env, input.accountId, input.fullName)) ?? repoId;
  }
  return repositoryGitCredential({ repoId, configuration, write: true, ttlSeconds: CREDENTIAL_TTL_SECONDS });
}
