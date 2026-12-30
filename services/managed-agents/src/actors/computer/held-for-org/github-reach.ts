// What GitHub lets each subject of this organization reach (design 034 section 2). A subject is the organization, for its
// people and their private bots, or a published bot, which may have a GitHub App of its own in a GitHub account.
//
// The Account says which installations act for the subject, one per GitHub account, and everything here, and every token
// after it, uses those and no other. So a bot with an App of its own in an account is refused what that App does not
// reach there, though the organization's does. The list last read is kept: one for the organization, which a bot
// without an App of its own shares, and one for each bot that has one.

import { listGitHubInstallationRepositories } from "../../../edge/github.js";
import type { AccountStub, ActingInstallation, BotRepository } from "../contract.js";
import type { ComputerInstallation, ComputerRepository } from "./github.js";

const REPOSITORY_PAGES = 10;

/** How often each asker may have a list that lacks a repository read again. Stamps are apart, so none holds up another. */
const RELIST = {
  /** A checkout, or what a bot can use. */
  named: { stamp: "named_relisted_at", every: 5 * 60_000 },
  /** A published bot's token: a repository renamed holds a bot up no longer than this. */
  token: { stamp: "bot_relisted_at", every: 60_000 },
} as const;

/** Where a definition refresh spent its time (`definition.refreshed`). */
export type DefinitionTiming = { accountMs: number; githubMs: number };

export interface GitHubReachDeps {
  account(): Pick<AccountStub, "listGitHubInstallations" | "mintGitHubInstallationToken">;
  setting(key: string): string | undefined;
  put(key: string, value: string): void;
  drop(key: string): void;
}

const ownList = (bot: string) => `repositories:${bot}`;
const active = (installations: ActingInstallation[]): ComputerInstallation[] =>
  installations.filter(({ state }) => state === "active").map(({ id, accountLogin }) => ({ id, accountLogin }));

/** `bot`, throughout: the published bot it is for; the organization when there is none. */
export class GitHubReach {
  constructor(private readonly deps: GitHubReachDeps) {}

  /** The installations that act for the subject and work now. */
  async installations(bot?: string): Promise<ComputerInstallation[]> {
    return active(await this.deps.account().listGitHubInstallations(bot));
  }

  /** As last listed. */
  listed(bot?: string): ComputerRepository[] {
    const own = bot === undefined ? undefined : this.deps.setting(ownList(bot));
    try {
      return JSON.parse(own ?? this.deps.setting("repositories") ?? "[]") as ComputerRepository[];
    } catch {
      return [];
    }
  }

  /**
   * Every repository the subject's installations grant, live from GitHub, and kept as `listed`. What is kept has also
   * what it had of an installation whose token failed, which the answer lacks: a repository missing from it is one no
   * longer granted, and a published bot's clone of it is removed (`botWorkspaceRepos`).
   */
  async refresh(bot?: string, timing?: DefinitionTiming): Promise<ComputerRepository[]> {
    const installations = await timed(timing, "accountMs", this.deps.account().listGitHubInstallations(bot));
    const repositories: ComputerRepository[] = [];
    const unanswered = new Set<string>();
    for (const installation of active(installations)) {
      const minted = await timed(timing, "accountMs", this.deps.account().mintGitHubInstallationToken({
        ...(bot === undefined ? {} : { bot }),
        installationId: installation.id,
        permissions: { metadata: "read" },
      }));
      if (minted.outcome !== "minted") {
        if (minted.outcome !== "not_connected") unanswered.add(installation.id);
        continue;
      }
      for (let page = 1, more = true; more && page <= REPOSITORY_PAGES; page += 1) {
        const result = await timed(timing, "githubMs", listGitHubInstallationRepositories({ token: minted.token, page, perPage: 100, details: true }));
        for (const repository of result.repositories) {
          repositories.push({
            installationId: installation.id,
            id: repository.id,
            fullName: repository.fullName,
            defaultBranch: repository.defaultBranch,
            archived: repository.archived,
            ...(repository.description ? { description: repository.description } : {}),
            ...(repository.language ? { language: repository.language } : {}),
            ...(repository.pushedAt ? { pushedAt: repository.pushedAt } : {}),
          });
        }
        more = result.nextCursor !== null;
      }
    }
    // An App of its own that is suspended or gone still makes the list the bot's: it is not the organization's to share.
    const own = bot !== undefined && installations.some((installation) => installation.own);
    // Before what is kept is read: else a list that was the bot's would be put in place of the organization's.
    if (bot !== undefined && !own) this.deps.drop(ownList(bot));
    const kept = this.listed(bot).filter((repository) => unanswered.has(repository.installationId));
    // Token selection needs only owner, name and installation; the index metadata stays out of storage.
    const list = JSON.stringify([...repositories, ...kept].map(({ description, language, pushedAt, ...rest }) => rest));
    this.deps.put(own ? ownList(bot) : "repositories", list);
    return repositories;
  }

  /** Listed now, because the kept list lacks one; undefined so soon after the last time that it is not asked again. */
  async relist(why: keyof typeof RELIST, bot?: string): Promise<ComputerRepository[] | undefined> {
    const { stamp, every } = RELIST[why];
    const at = bot !== undefined && this.deps.setting(ownList(bot)) !== undefined ? `${stamp}:${bot}` : stamp;
    if (Date.now() - Number(this.deps.setting(at) ?? 0) < every) return undefined;
    // From when a listing began, so also one that failed.
    this.deps.put(at, String(Date.now()));
    return this.refresh(bot);
  }

  /** The bot acts through another App now, or what its App reaches is another: nothing read before counts, nor when. */
  forget(bot: string): void {
    this.deps.drop(ownList(bot));
    for (const { stamp } of Object.values(RELIST)) this.deps.drop(`${stamp}:${bot}`);
  }

  /** Those with these names, with GitHub's ids: as last listed, else listed now. A name not found is left out. */
  async named(names: string[], bot?: string): Promise<BotRepository[]> {
    const wanted = new Set(names.map((name) => name.toLowerCase()));
    const among = (list: ComputerRepository[]) => list.flatMap(({ id, fullName }) => (id !== undefined && wanted.has(fullName.toLowerCase()) ? [{ id, fullName }] : []));
    const known = among(this.listed(bot));
    if (known.length === wanted.size) return known;
    const list = await this.relist("named", bot);
    return list ? among(list) : known;
  }
}

/** `work`, with the time it took added to `timing[part]`. */
async function timed<T>(timing: DefinitionTiming | undefined, part: keyof DefinitionTiming, work: Promise<T>): Promise<T> {
  const started = Date.now();
  try {
    return await work;
  } finally {
    if (timing) timing[part] += Date.now() - started;
  }
}
