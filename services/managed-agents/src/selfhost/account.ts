// The self-hosted gateway's ACCOUNTS binding (spike): the hosted Account object holds GitHub App
// installations, managed model credentials and service connections. This stand-in keeps what a
// self-hosted gateway has: /setup's configuration (setup.ts), the organization's model credential
// from it, and the GitHub App /setup stored with its installations. The Computer actor reads the
// credential the way it reads a hosted organization's managed key (`resolveManagedModelCredential`),
// and installations and their tokens through the hosted Account's GitHub methods, mirrored here with
// the same signatures (the shared steps are edge/github-app.ts), so no Computer code changes. It
// answers "none" to the rest (service connections, agents, projects).
//
// Secret values are sealed (crypto/seal.ts, BLUE_CHANNEL_ENCRYPTION_KEY) and never returned by
// `status` or any GitHub method; only `resolveManagedModelCredential`, `slackApp`, `signIn` and the
// GitHub App's own calls to GitHub unseal.

import { DurableObject } from "cloudflare:workers";
import { seal, unseal } from "../crypto/seal.js";
import { authorizedGitHubInstallations, type GitHubAppCredentials, mintGitHubAppToken } from "../edge/github-app.js";
import type { GitHubInstallationSummary } from "../edge/github.js";
import type { GitHubAppPermission, GitHubInstallation, GitHubTokenMint, ProjectEnvironmentName } from "../protocol.js";
import type { SetupStatus, SetupWrite } from "./setup.js";

interface Sealed {
  sealed: string;
  at: string;
}

/** What is stored under `setup`: plain fields and sealed secrets. */
interface Stored {
  claude?: Sealed & { kind: "api-key" | "oauth" };
  hostsAcknowledgedAt?: string;
  finishedAt?: string;
  slack?: { clientId: string; clientSecret?: Sealed; signingSecret?: Sealed };
  oidc?: { issuer: string; clientId: string; clientSecret?: Sealed };
  workos?: { clientId: string; apiKey?: Sealed; ownerEmail?: string };
  /** `webhookSecret`: only from an earlier /setup; there is no GitHub webhook endpoint here. */
  github?: { appId: string; slug: string; clientId?: string; privateKey?: Sealed; clientSecret?: Sealed; webhookSecret?: Sealed };
}

/** An installation of /setup's GitHub App, stored under `gh-installation:<id>`: what the hosted Account's row holds. */
interface StoredInstallation extends GitHubInstallation {
  githubAppId: number;
  githubAccountId: number;
}

/** A pending connect (`gh-state:<nonce hash>`), as the hosted Account's github_connect_states. */
interface ConnectState {
  expiresAt: number;
  usedAt?: number;
}

interface AccountEnv {
  BLUE_CHANNEL_ENCRYPTION_KEY?: string;
}

const KEY = "setup";
const INSTALLATION = "gh-installation:";
const STATE = "gh-state:";

export class SelfhostAccountDurableObject extends DurableObject<AccountEnv> {
  // ------------------------------------------------------------------ GitHub (the hosted Account's signatures)

  /** The GitHub App /setup stored, once complete (the hosted Account needs the same five values). Never its key or secret. */
  async getGitHubApp(): Promise<{ appId: number; slug: string; clientId: string } | null> {
    const app = await this.gitHubAppConfig();
    return app ? { appId: app.appId, slug: app.slug, clientId: app.clientId } : null;
  }
  /** The dashboard's Connections page (GET /v1/connections): no tool connections here. */
  async listConnections(_ownerUserId?: string): Promise<[]> {
    return [];
  }
  /** The Connections page's agents (GET /v1/agents): agents are a hosted product. */
  async listAgents(): Promise<[]> {
    return [];
  }

  /** POST /v1/github/connect: a nonce's hash the callback must bring back. Projects are hosted only. */
  async createGitHubConnectState(input: { nonceHash: string; projectId?: string; environments?: ProjectEnvironmentName[]; ttlSeconds?: number }): Promise<void> {
    if (input.projectId) throw new Error("Project not found");
    const now = Date.now();
    const expired = [...(await this.ctx.storage.list<ConnectState>({ prefix: STATE })).entries()].filter(([, state]) => state.expiresAt < now).map(([key]) => key);
    if (expired.length) await this.ctx.storage.delete(expired);
    await this.ctx.storage.put(STATE + input.nonceHash, { expiresAt: now + (input.ttlSeconds ?? 1800) * 1000 } satisfies ConnectState);
  }

  /** The callback's state, once: null when unknown, used or expired. */
  async consumeGitHubConnectState(nonceHash: string): Promise<{ projectId?: string; environments: ProjectEnvironmentName[] } | null> {
    // A Durable Object's storage calls run without interleaving between awaits of storage alone, so two
    // callbacks with one state cannot both see it unused.
    const state = await this.ctx.storage.get<ConnectState>(STATE + nonceHash);
    if (!state || state.usedAt || state.expiresAt < Date.now()) return null;
    await this.ctx.storage.put(STATE + nonceHash, { ...state, usedAt: Date.now() } satisfies ConnectState);
    return { environments: [] };
  }

  /**
   * GET /v1/github/callback: records the installations the person who authorized `code` can reach,
   * as the hosted Account does (one record per GitHub account). Throws `GitHubMintError` from GitHub.
   */
  async bindGitHubInstallation(input: { githubInstallationId?: number; code: string; projectId?: string; environments?: ProjectEnvironmentName[] }): Promise<GitHubInstallation | null> {
    if (input.projectId) return null;
    const app = await this.gitHubAppConfig();
    if (!app) return null;
    const summaries = await authorizedGitHubInstallations(app, {
      ...(input.githubInstallationId ? { githubInstallationId: input.githubInstallationId } : {}),
      code: input.code,
    });
    if (!summaries) return null;
    const recorded = [];
    for (const summary of summaries) recorded.push(await this.recordInstallation(summary));
    return recorded[0] ?? null;
  }

  async listGitHubInstallations(): Promise<GitHubInstallation[]> {
    const all = [...(await this.ctx.storage.list<StoredInstallation>({ prefix: INSTALLATION })).values()];
    return all.sort((a, b) => a.accountLogin.localeCompare(b.accountLogin) || a.id.localeCompare(b.id)).map(publicInstallation);
  }

  async getGitHubInstallation(installationId: string): Promise<GitHubInstallation | null> {
    const stored = await this.ctx.storage.get<StoredInstallation>(INSTALLATION + installationId);
    return stored ? publicInstallation(stored) : null;
  }

  /** A token for one of the installations, by its connection id; the hosted Account's `mintGitHubInstallationToken`. */
  async mintGitHubInstallationToken(input: {
    installationId: string;
    /** Omitted: every permission the installation grants (the computer's git and gh). */
    permissions?: Record<string, GitHubAppPermission>;
    /** Narrow the token to these repositories (bare names in the installation's account). */
    repositories?: string[];
  }): Promise<GitHubTokenMint> {
    const stored = await this.ctx.storage.get<StoredInstallation>(INSTALLATION + input.installationId);
    if (!stored || stored.state !== "active") return { outcome: "not_connected" };
    const app = await this.gitHubAppConfig();
    if (!app) return { outcome: "app_not_configured" };
    const minted = await mintGitHubAppToken(app, {
      githubInstallationId: stored.githubInstallationId,
      ...(input.permissions ? { permissions: input.permissions } : {}),
      ...(input.repositories?.length ? { repositories: input.repositories } : {}),
    });
    if (minted.outcome === "failed" && minted.code === "installation_not_found") {
      await this.ctx.storage.put(INSTALLATION + stored.id, { ...stored, state: "deleted", updatedAt: new Date().toISOString() } satisfies StoredInstallation);
    }
    return minted;
  }

  /** One installation, matched by GitHub's installation id or the app and GitHub account, so a reinstall keeps its id. */
  private async recordInstallation(summary: GitHubInstallationSummary): Promise<GitHubInstallation> {
    const existing = [...(await this.ctx.storage.list<StoredInstallation>({ prefix: INSTALLATION })).values()].find(
      (i) => i.githubInstallationId === summary.installationId || (i.githubAppId === summary.appId && i.githubAccountId === summary.accountId),
    );
    const now = new Date().toISOString();
    const stored: StoredInstallation = {
      id: existing?.id ?? `ghi_${crypto.randomUUID().replaceAll("-", "")}`,
      githubInstallationId: summary.installationId,
      githubAppId: summary.appId,
      githubAccountId: summary.accountId,
      accountLogin: summary.accountLogin,
      accountType: summary.accountType,
      repositorySelection: summary.repositorySelection,
      state: summary.suspended ? "suspended" : "active",
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    await this.ctx.storage.put(INSTALLATION + stored.id, stored);
    return publicInstallation(stored);
  }

  /** The app's credentials, unsealed for GitHub calls in this object; null until /setup has all five. */
  private async gitHubAppConfig(): Promise<GitHubAppCredentials | null> {
    const github = (await this.stored()).github;
    const appId = Number.parseInt(github?.appId ?? "", 10);
    if (!github || !Number.isSafeInteger(appId) || appId <= 0 || !github.slug || !github.clientId || !github.privateKey || !github.clientSecret) return null;
    return {
      appId,
      slug: github.slug,
      clientId: github.clientId,
      privateKey: await this.open(github.privateKey, "github.privateKey"),
      clientSecret: await this.open(github.clientSecret, "github.clientSecret"),
    };
  }

  async listComputerServiceAttachments(): Promise<[]> {
    return [];
  }
  async grantableComputerConnections(): Promise<[]> {
    return [];
  }
  async getConnection(): Promise<null> {
    return null;
  }
  async getConnectionForUser(): Promise<null> {
    return null;
  }

  /** The organization's model credential: the Claude credential /setup stored, whatever `provider` the actor names. */
  async resolveManagedModelCredential(_provider?: string): Promise<{ id: string; key: string } | null> {
    const claude = (await this.stored()).claude;
    if (!claude) return null;
    return { id: `selfhost-${claude.kind}`, key: await this.open(claude, "claude") };
  }

  // ------------------------------------------------------------------ /setup (setup.ts)

  async status(): Promise<SetupStatus> {
    const s = await this.stored();
    return {
      claude: s.claude ? { set: true, kind: s.claude.kind, at: s.claude.at } : { set: false },
      hostsAcknowledged: !!s.hostsAcknowledgedAt,
      finished: !!s.finishedAt,
      slack: s.slack ? { clientId: s.slack.clientId, clientSecret: !!s.slack.clientSecret, signingSecret: !!s.slack.signingSecret } : null,
      oidc: s.oidc ? { issuer: s.oidc.issuer, clientId: s.oidc.clientId, clientSecret: !!s.oidc.clientSecret } : null,
      workos: s.workos ? { clientId: s.workos.clientId, apiKey: !!s.workos.apiKey, ownerEmail: s.workos.ownerEmail ?? null } : null,
      github: s.github
        ? { appId: s.github.appId, slug: s.github.slug, clientId: s.github.clientId ?? null, privateKey: !!s.github.privateKey, clientSecret: !!s.github.clientSecret }
        : null,
    };
  }

  /** One step's values, already checked by setup.ts. An empty or absent secret keeps the stored one. */
  async write(w: SetupWrite): Promise<void> {
    const s = await this.stored();
    const keep = async (old: Sealed | undefined, value: string | undefined, field: string) => (value ? await this.sealAs(value, field) : old);
    switch (w.step) {
      case "claude":
        s.claude = { ...(await this.sealAs(w.token, "claude")), kind: w.kind };
        break;
      case "claude-delete":
        delete s.claude;
        break;
      case "hosts-ack":
        s.hostsAcknowledgedAt = new Date().toISOString();
        break;
      case "finish":
        s.finishedAt = new Date().toISOString();
        break;
      case "slack":
        s.slack = {
          clientId: w.clientId,
          clientSecret: await keep(s.slack?.clientSecret, w.clientSecret, "slack.clientSecret"),
          signingSecret: await keep(s.slack?.signingSecret, w.signingSecret, "slack.signingSecret"),
        };
        break;
      case "oidc":
        s.oidc = { issuer: w.issuer, clientId: w.clientId, clientSecret: await keep(s.oidc?.clientSecret, w.clientSecret, "oidc.clientSecret") };
        break;
      case "workos":
        s.workos = { clientId: w.clientId, apiKey: await keep(s.workos?.apiKey, w.apiKey, "workos.apiKey"), ownerEmail: w.ownerEmail };
        break;
      case "github":
        s.github = {
          appId: w.appId,
          slug: w.slug,
          clientId: w.clientId,
          privateKey: await keep(s.github?.privateKey, w.privateKey, "github.privateKey"),
          clientSecret: await keep(s.github?.clientSecret, w.clientSecret, "github.clientSecret"),
          // Stored by an earlier /setup, which asked for it; kept, never asked for again.
          webhookSecret: s.github?.webhookSecret,
        };
        break;
    }
    await this.ctx.storage.put(KEY, s);
  }

  /** The Slack app's credentials for the entry's Slack routes (SLACK_COMPUTER_*); null until all three are set. */
  async slackApp(): Promise<{ clientId: string; clientSecret: string; signingSecret: string } | null> {
    const slack = (await this.stored()).slack;
    if (!slack?.clientSecret || !slack.signingSecret) return null;
    return {
      clientId: slack.clientId,
      clientSecret: await this.open(slack.clientSecret, "slack.clientSecret"),
      signingSecret: await this.open(slack.signingSecret, "slack.signingSecret"),
    };
  }

  /** The WorkOS app and owner's email for api-edge's sign-in (entry.ts's SelfhostSignIn); null until both keys are set. */
  async signIn(): Promise<{ clientId: string; apiKey: string; ownerEmail: string | null } | null> {
    const workos = (await this.stored()).workos;
    if (!workos?.apiKey) return null;
    return { clientId: workos.clientId, apiKey: await this.open(workos.apiKey, "workos.apiKey"), ownerEmail: workos.ownerEmail ?? null };
  }

  private async stored(): Promise<Stored> {
    return (await this.ctx.storage.get<Stored>(KEY)) ?? {};
  }

  private async sealAs(value: string, field: string): Promise<Sealed> {
    return { sealed: await seal(value, this.env.BLUE_CHANNEL_ENCRYPTION_KEY, "selfhost-setup", field), at: new Date().toISOString() };
  }

  private open(value: Sealed, field: string): Promise<string> {
    return unseal(value.sealed, this.env.BLUE_CHANNEL_ENCRYPTION_KEY, "selfhost-setup", field);
  }
}

/** What the hosted Account returns of an installation: no app or GitHub account ids. */
function publicInstallation(stored: StoredInstallation): GitHubInstallation {
  const { githubAppId: _app, githubAccountId: _account, ...installation } = stored;
  return installation;
}
