// The CI queue's GitHub calls (work 168 PR 4): just-in-time runners in the organization's runner
// group, their removal, and the failing check run that says why a job did not run. Tokens are
// minted by the organization's Account object (it holds the App key) with the runner permissions
// alone, or `checks: write` alone.
//
// Invariants:
// - Runners register in the `opencomputer` group, created when missing with
//   `allows_public_repositories: false`; where GitHub refuses custom groups (403 or 422: they may
//   need a paid GitHub plan), in the Default group (id 1).
// - No runner is minted into a group that allows public repositories, whichever group it is: a JIT
//   runner takes any queued job in the org with its labels, so a public repository's job could
//   otherwise take a runner minted for a private one. The group's setting is checked before its id
//   is used (and again whenever the cached id expires); a group that allows public repositories is
//   refused with PublicRunnerGroupError and the job waits, then fails.
// - A runner's labels are exactly its job's `runs-on` labels, so a runner for one size never takes
//   a job of another.
// - Tokens and JIT configs are never logged or stored; the group id is cached for GROUP_TTL_MS.

import {
  CI_RUNNER_GROUP,
  GitHubMintError,
  RUNNER_GITHUB_PERMISSIONS,
  createGitHubCheckRun,
  deleteGitHubRunner,
  ensureGitHubRunnerGroup,
  generateGitHubJitConfig,
  getGitHubRunnerGroup,
  getGitHubWorkflowJob,
  type GitHubJitRunner,
  type GitHubRunnerGroup,
  type GitHubWorkflowJob,
} from "../../edge/github.js";
import type { FailMessage } from "./route.js";

/** GitHub's Default runner group: always id 1. */
export const DEFAULT_RUNNER_GROUP_ID = 1;
const GROUP_TTL_MS = 60 * 60_000;
export const CI_CHECK_NAME = "OpenComputer CI";

/** The runner group allows public repositories: no runner is minted into it. */
export class PublicRunnerGroupError extends Error {
  constructor(readonly group: string) {
    super(`the "${group}" runner group allows public repositories; turn that off in the organization's Actions runner groups`);
  }
}

export interface CiGitHub {
  jitRunner(r: { org: string; installationId: string; name: string; labels: string[] }): Promise<GitHubJitRunner>;
  /** Removes the runner; a runner GitHub already removed is fine. */
  deleteRunner(r: { org: string; installationId: string; runnerId: number }): Promise<void>;
  /** A completed, failing check run on the head commit; false when it could not be written. */
  failCheck(r: { installationId: string; repository: string; headSha: string; jobName?: string }, m: FailMessage): Promise<boolean>;
  /** The job as GitHub sees it now (`actions: read`), for webhooks that never came; null when GitHub no longer knows it. */
  job?(r: { installationId: string; repository: string; jobId: number }): Promise<GitHubWorkflowJob | null>;
}

type Mint = (installationId: string, permissions: Record<string, "read" | "write">) => Promise<{ outcome: string; token?: string; message?: string }>;

export interface GitHubCiDeps {
  mint: Mint;
  /** The cached runner group id (store settings). */
  cached(key: string): string | undefined;
  cache(key: string, value: string): void;
  now(): number;
  warn(event: string, fields: Record<string, unknown>): void;
}

export class GitHubCiApi implements CiGitHub {
  constructor(private readonly d: GitHubCiDeps) {}

  private async token(installationId: string, permissions: Record<string, "read" | "write">): Promise<string> {
    const minted = await this.d.mint(installationId, permissions);
    if (minted.outcome !== "minted" || !minted.token) {
      throw new Error(`GitHub token not minted (${minted.outcome}${minted.message ? `: ${minted.message}` : ""})`);
    }
    return minted.token;
  }

  /** The `opencomputer` group's id, or the Default group's where custom groups are refused. */
  async groupId(token: string, org: string): Promise<number> {
    const key = `runnerGroup:${org}`;
    const cached = this.d.cached(key);
    if (cached) {
      const [id, at] = cached.split(":").map(Number);
      if (id && at && this.d.now() - at < GROUP_TTL_MS) return id;
    }
    let group: GitHubRunnerGroup;
    try {
      group = await ensureGitHubRunnerGroup({ token, org, name: CI_RUNNER_GROUP });
    } catch (error) {
      if (!(error instanceof GitHubMintError && (error.status === 403 || error.status === 422))) throw error;
      this.d.warn("ci.runner_group_fallback", { org, status: error.status });
      group = await getGitHubRunnerGroup({ token, org, id: DEFAULT_RUNNER_GROUP_ID });
    }
    if (group.allowsPublicRepositories) {
      this.d.warn("ci.runner_group_public", { org, group: group.name, id: group.id });
      throw new PublicRunnerGroupError(group.name);
    }
    this.d.cache(key, `${String(group.id)}:${String(this.d.now())}`);
    return group.id;
  }

  async jitRunner(r: { org: string; installationId: string; name: string; labels: string[] }): Promise<GitHubJitRunner> {
    const token = await this.token(r.installationId, { ...RUNNER_GITHUB_PERMISSIONS } as Record<string, "read" | "write">);
    const runnerGroupId = await this.groupId(token, r.org);
    return generateGitHubJitConfig({ token, org: r.org, name: r.name, runnerGroupId, labels: r.labels });
  }

  async deleteRunner(r: { org: string; installationId: string; runnerId: number }): Promise<void> {
    const token = await this.token(r.installationId, { ...RUNNER_GITHUB_PERMISSIONS } as Record<string, "read" | "write">);
    await deleteGitHubRunner({ token, org: r.org, runnerId: r.runnerId });
  }

  async job(r: { installationId: string; repository: string; jobId: number }): Promise<GitHubWorkflowJob | null> {
    const token = await this.token(r.installationId, { actions: "read" });
    return getGitHubWorkflowJob({ token, fullName: r.repository, jobId: r.jobId });
  }

  async failCheck(r: { installationId: string; repository: string; headSha: string; jobName?: string }, m: FailMessage): Promise<boolean> {
    try {
      const token = await this.token(r.installationId, { checks: "write" });
      await createGitHubCheckRun({
        token,
        fullName: r.repository,
        headSha: r.headSha,
        name: r.jobName ? `${CI_CHECK_NAME}: ${r.jobName}`.slice(0, 100) : CI_CHECK_NAME,
        status: "completed",
        conclusion: "failure",
        detailsUrl: m.link,
        output: { title: m.title, summary: `${m.text}\n\n${m.link}` },
      });
      return true;
    } catch (error) {
      this.d.warn("ci.check_run_failed", { repository: r.repository, message: error instanceof Error ? error.message : String(error) });
      return false;
    }
  }
}
