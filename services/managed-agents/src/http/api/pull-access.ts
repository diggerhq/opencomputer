// A result's pull request on GitHub, with an installation token as the Computer gets one: what
// `GET /work/results/{id}/diff` reads with and `POST /work/results/{id}/merge` writes with.

import type { ActorEnv } from "../../actors/addresses.js";
import type { ResultRow } from "../../actors/org/contract.js";
import type { Principal } from "../../auth/principal.js";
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

/** The pull request a result names and a token for it, or the response that says why not. */
export async function pullAccess(env: PullEnv, p: Principal, row: ResultRow | null, permissions: Record<string, "read" | "write">, out: Reply): Promise<PullAccess | Response> {
  const pull = row ? PULL_URL.exec(row.ref) : null;
  if (!pull) return out.error(404, "not_found", "This result is not a GitHub pull request.");
  const [, owner, repo, number] = pull as unknown as [string, string, string, string];
  const account = env.ACCOUNTS.getByName(p.org) as unknown as {
    gitHubRepoToken(input: { owner: string; repo: string; permissions: Record<string, "read" | "write"> }): Promise<GitHubTokenMint | { outcome: "no_installation"; message: string }>;
  };
  const unavailable = () => out.error(503, "unavailable", "GitHub did not answer. Try again shortly.", { retryAfterMs: 5_000 });
  // One call: the owner's installation, and its token, which the account reuses while it lasts.
  const minted = await account.gitHubRepoToken({ owner, repo, permissions });
  if (minted.outcome === "no_installation") return out.error(409, "github_not_connected", minted.message);
  if (minted.outcome === "not_connected") return out.error(409, "github_not_connected", "GitHub is not connected for this organization; connect it on the Computer page");
  if (minted.outcome !== "minted") return unavailable();
  return { owner, repo, number, github: repoCall(minted.token, owner, repo), unavailable };
}
