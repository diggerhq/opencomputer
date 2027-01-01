// Every call Org makes out, and where each goes. The class owes and sends them (durable-object.ts).

import { attachmentsOf, type Attachments } from "../../attachments/store.js";
import { computerSessionId } from "../../host-protocol/session-key.js";
import { computerOf, liveOf, logOf, slackOf } from "../addresses.js";
import type { ComputerRpc } from "../computer/contract.js";
import type { LiveRpc } from "../live/contract.js";
import type { SessionLogRpc } from "../session-log/contract.js";
import type { SlackRpc } from "../slack/contract.js";
import type { OrgEnv } from "./durable-object.js";
import { membersAmong } from "./members.js";
import type { Fetch, StoredRepository, TokenMinter } from "./repository.js";

/** Every call Org makes out. A test replaces members of it. */
export interface OrgOut {
  computer(machine: string): Pick<ComputerRpc, "start" | "stop" | "setAccess" | "setSurfaces" | "changed" | "accessCarry" | "botGrants" | "grantsOfBots" | "repositoryForBot" | "givableToBot" | "putBotGrant" | "removeBotGrant" | "endBot" | "gitHubIdentityChanged" | "bindMachine">;
  log(sessionId: string): Pick<SessionLogRpc, "setAccess" | "accept" | "destroy" | "events">;
  slack(): Pick<SlackRpc, "announce" | "notify" | "sessionGone" | "dropBotApp" | "askOwner" | "botsInSlack">;
  live(): Pick<LiveRpc, "publish">;
  /** The usage row of a created session (D1 `session_creations`). */
  created(sessionId: string, createdAt: number): Promise<void>;
  /**
   * D1 `github_installation_orgs`: the organization uses this GitHub installation, so the App's pull request
   * webhooks reach its Org (spec 40.9). Throws when it could not be written; the owed call is tried again.
   */
  installationIndexed(installationId: string): Promise<void>;
  /** The knowledge repository setting the retired Work board held, read once (the `board` alarm). */
  boardRepository(): Promise<StoredRepository | null>;
  /** The organization's Account object, or null where it is not bound. */
  account(): TokenMinter | null;
  /** The attachments' object store, or null where none is configured: a delete is then nothing to do. */
  attachments(): Attachments | null;
  /** Those of `people` who are members of the organization; null where there is no edge to ask. Throws when it does not answer. */
  members(people: string[]): Promise<string[] | null>;
  fetch: Fetch;
}

export function orgOut(env: () => OrgEnv, org: () => string): OrgOut {
  return {
    computer: (machine) => computerOf(env(), machine),
    log: (sessionId) => logOf(env(), sessionId),
    slack: () => slackOf(env(), org()),
    live: () => liveOf(env(), org()),
    created: async (sessionId, createdAt) => {
      await env().SERVERLESS_AGENTS_DB?.prepare("INSERT INTO session_creations (session_id, account_id, source, created_at) VALUES (?, ?, 'computer', ?) ON CONFLICT(session_id) DO NOTHING")
        .bind(computerSessionId(sessionId), org(), new Date(createdAt).toISOString())
        .run();
    },
    async installationIndexed(installationId) {
      const db = env().SERVERLESS_AGENTS_DB;
      const account = this.account();
      if (!db || !account) return;
      const installation = await account.getGitHubInstallation(installationId);
      // Removed since: nothing to index; choosing a repository again checks it.
      if (!installation?.githubInstallationId) return;
      await db.prepare("INSERT OR REPLACE INTO github_installation_orgs (github_installation_id, account_id, installation_id) VALUES (?, ?, ?)")
        .bind(installation.githubInstallationId, org(), installationId)
        .run();
    },
    boardRepository: async () =>
      env().WORK_INDEX ? ((env().WORK_INDEX!.getByName(org()) as unknown as { repository(): Promise<StoredRepository | null> }).repository()) : null,
    account: () => (env().ACCOUNTS ? (env().ACCOUNTS!.getByName(org()) as unknown as TokenMinter) : null),
    attachments: () => attachmentsOf(env()),
    members: (people) => membersAmong(env(), org(), people),
    fetch: (url, init) => fetch(url, init),
  };
}
