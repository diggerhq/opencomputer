// A result's pull request on GitHub, with an installation token as the Computer gets one: what
// `GET /work/results/{id}/diff` reads with and `POST /work/results/{id}/merge` writes with.

import type { ActorEnv } from "../../actors/addresses.js";
import { type ComputerInstallation, selectTokenTarget } from "../../actors/computer/held-for-org/github.js";
import type { OrgRpc, ResultRow } from "../../actors/org/contract.js";
import { CLOSED_WORDS, type Principal } from "../../auth/principal.js";
import { repoCall, type RepoCall } from "../../edge/github-pull.js";
import type { GitHubTokenMint } from "../../protocol.js";
import type { Reply } from "./reply.js";

/** The actors, and the legacy account object that mints installation tokens. */
export type PullEnv = ActorEnv & { ACCOUNTS: DurableObjectNamespace };

const PULL_URL = /^https:\/\/github\.com\/([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100})\/pull\/([1-9]\d{0,9})\/?$/;

export type PullAccess = {
  owner: string;
  repo: string;
  number: string;
  /** A call to GitHub's API with the token. */
  github: RepoCall;
  unavailable(): Response;
};

/**
 * The pull request a result names and a token for it, or the response that says why not. Anyone's agent names any URL,
 * so on a published bot's thread the token is for a repository the bot was given, with the rights asked for, and no other
 * (design 031 3.2); on a person's thread it is the organization's.
 */
export async function pullAccess(env: PullEnv, p: Principal, row: ResultRow | null, permissions: Record<string, "read" | "write">, org: () => OrgRpc, out: Reply): Promise<PullAccess | Response> {
  const pull = row ? PULL_URL.exec(row.ref) : null;
  if (!pull) return out.error(404, "not_found", "This result is not a GitHub pull request.");
  const [, owner, repo, number] = pull as unknown as [string, string, string, string];
  const account = env.ACCOUNTS.getByName(p.org) as unknown as {
    listGitHubInstallations(): Promise<{ id: string | number; accountLogin: string; state: string }[]>;
    mintGitHubInstallationToken(input: { bot?: string; installationId: string; repositories?: string[]; repositoryIds?: number[]; permissions?: Record<string, "read" | "write"> }): Promise<GitHubTokenMint>;
  };
  const unavailable = () => out.error(503, "unavailable", "GitHub did not answer. Try again shortly.", { retryAfterMs: 5_000 });
  const rights = Object.values(permissions).includes("write") ? "write" : "read";
  const reach = await org().reachOf(row!.sessionId, `${owner}/${repo}`, rights);
  if (typeof reach === "object" && "none" in reach) {
    // Whoever may read the thread reads this, so not to them as the one who left.
    const why = reach.none === "not_given" ? `This bot was not given ${owner}/${repo} to ${rights}.` : reach.none === "not_in_audience" ? "The person this conversation is with can no longer write to the bot." : CLOSED_WORDS[reach.none];
    return out.error(403, "forbidden", why, { reason: reach.none });
  }
  const as = async (from: { bot?: string; installationId: string }, only: { repositories: string[] } | { repositoryIds: number[] }) => {
    const minted = await account.mintGitHubInstallationToken({ ...from, ...only, permissions });
    return minted.outcome === "minted" ? { owner, repo, number, github: repoCall(minted.token, owner, repo), unavailable } : unavailable();
  };
  if (reach !== "org") return as({ bot: reach.bot, installationId: reach.installationId }, { repositoryIds: [reach.repositoryId] });
  const installations: ComputerInstallation[] = (await account.listGitHubInstallations())
    .filter((i) => i.state === "active")
    .map((i) => ({ id: String(i.id), accountLogin: i.accountLogin }));
  const target = selectTokenTarget([`${owner}/${repo}`], installations, []);
  if (!target.ok) return out.error(409, "github_not_connected", target.error);
  return as({ installationId: target.installationId }, { repositories: [repo] });
}
