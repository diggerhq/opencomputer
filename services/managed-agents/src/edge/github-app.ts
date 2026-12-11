// The GitHub App steps an Account object takes, shared by the hosted Account (account-do.ts, the app
// from OC_GITHUB_APP_*) and the self-hosted one (selfhost/account.ts, the app /setup stored): which
// installations an install callback's OAuth code proves the person can reach, and an installation
// token as a value. Storage stays with each object.

import type { GitHubAppPermission, GitHubTokenMint } from "../protocol.js";
import {
  exchangeGitHubUserCode,
  GitHubMintError,
  gitHubAppJwt,
  type GitHubInstallationSummary,
  importGitHubAppKey,
  listGitHubUserInstallations,
  mintGitHubInstallationToken,
  waitForGitHubUserInstallation,
} from "./github.js";

/** A GitHub App's credentials; never leaves the Account object. */
export interface GitHubAppCredentials {
  appId: number;
  slug: string;
  privateKey: string;
  clientId: string;
  clientSecret: string;
}

/**
 * The app's installations the person who authorized `code` can reach: the one GitHub's callback
 * named, else every one of this app they can see. `single`: exactly one, or `installation_ambiguous`
 * (a project binds one). Null when one is another app's. Throws `GitHubMintError`.
 */
export async function authorizedGitHubInstallations(
  app: Pick<GitHubAppCredentials, "appId" | "clientId" | "clientSecret">,
  input: { githubInstallationId?: number; code: string; single?: boolean },
): Promise<GitHubInstallationSummary[] | null> {
  const userToken = await exchangeGitHubUserCode({ clientId: app.clientId, clientSecret: app.clientSecret, code: input.code });
  let summaries: GitHubInstallationSummary[];
  if (input.githubInstallationId) {
    summaries = [await waitForGitHubUserInstallation(userToken, input.githubInstallationId)];
  } else {
    const matching = (await listGitHubUserInstallations(userToken)).filter((installation) => installation.appId === app.appId);
    if (matching.length === 0) {
      throw new GitHubMintError("installation_not_found", "No installation is accessible to the authorizing user");
    }
    if (input.single && matching.length !== 1) {
      throw new GitHubMintError("installation_ambiguous", "More than one installation is accessible to the authorizing user");
    }
    summaries = matching;
  }
  return summaries.some((summary) => summary.appId !== app.appId) ? null : summaries;
}

/**
 * An installation token, as a value, never a thrown `GitHubMintError`: a custom error class does not
 * cross the Durable Object RPC boundary with its `code`. `failed` with `installation_not_found`
 * means GitHub no longer has the installation.
 */
export async function mintGitHubAppToken(
  app: Pick<GitHubAppCredentials, "appId" | "privateKey">,
  input: {
    githubInstallationId: number;
    /** Omitted: every permission the installation grants. */
    permissions?: Record<string, GitHubAppPermission>;
    /** Bare repository names in the installation's account; omitted: all it grants. */
    repositories?: string[];
  },
): Promise<GitHubTokenMint> {
  try {
    const key = await importGitHubAppKey(app.privateKey);
    const minted = await mintGitHubInstallationToken({
      appJwt: await gitHubAppJwt(app.appId, key),
      installationId: input.githubInstallationId,
      ...(input.permissions ? { permissions: input.permissions } : {}),
      ...(input.repositories?.length ? { repositories: input.repositories } : {}),
    });
    return { outcome: "minted", token: minted.token, expiresAt: minted.expiresAt };
  } catch (error) {
    if (!(error instanceof GitHubMintError)) throw error;
    return {
      outcome: "failed",
      code: error.code,
      message: error.message,
      retryable: error.retryable,
      ...(error.retryAfterSeconds !== undefined ? { retryAfterSeconds: error.retryAfterSeconds } : {}),
    };
  }
}
