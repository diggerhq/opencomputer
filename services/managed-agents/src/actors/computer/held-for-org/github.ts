// GitHub for the computer (work 052, decision 9): tokens are minted from the
// organization's managed GitHub App installations (work 028), and the
// computer's repositories are the ones those installations grant. Pure: the
// Durable Object fetches installations and repositories and mints through
// AccountDurableObject.

import type { BotRepository, RepositoryRights } from "../contract.js";
import type { BotRepositoryRow } from "./bot-repositories.js";
import type { PublishedBot, WorkspaceDefinition, WorkspaceRepo } from "../../../host-protocol/workspace.js";

export interface ComputerInstallation {
  /** bluecode's connection id for the installation. */
  id: string;
  accountLogin: string;
}

export interface ComputerRepository {
  installationId: string;
  /** GitHub's, which stays when it is renamed. Absent in a list kept from before it was. */
  id?: number;
  /** `owner/name`. */
  fullName: string;
  defaultBranch: string;
  archived: boolean;
  description?: string;
  language?: string;
  /** ISO time of the last push. */
  pushedAt?: string;
}

export type TokenTarget =
  | { ok: true; installationId: string; repositories?: string[] }
  | { ok: false; error: string };

/**
 * Which installation a token for `repos` (`owner/name` as git's credential
 * helper sends them, or a bare name) comes from, narrowed to those
 * repositories. A token covers one installation, so every repository must
 * belong to the same one. Without repositories (the `gh` shim), the
 * organization's only installation, or its first by account name when it has
 * several, unnarrowed.
 */
export function selectTokenTarget(
  repos: string[] | undefined,
  installations: ComputerInstallation[],
  repositories: ComputerRepository[],
): TokenTarget {
  if (!installations.length) {
    return { ok: false, error: "GitHub is not connected for this organization; connect it on the Computer page" };
  }
  const wanted = [...new Set((repos ?? []).map((repo) => repo.trim().replace(/\.git$/, "")).filter(Boolean))];
  if (!wanted.length) {
    const first = [...installations].sort((a, b) => a.accountLogin.localeCompare(b.accountLogin))[0]!;
    return { ok: true, installationId: first.id };
  }
  const byLogin = new Map(installations.map((installation) => [installation.accountLogin.toLowerCase(), installation]));
  const chosen = new Set<string>();
  const names: string[] = [];
  for (const repo of wanted) {
    const [owner, name] = repo.includes("/") ? repo.split("/", 2) : [undefined, repo];
    if (!name) return { ok: false, error: `invalid repository ${repo}` };
    let installation = owner ? byLogin.get(owner.toLowerCase()) : undefined;
    if (!owner) {
      const matches = repositories.filter((r) => r.fullName.split("/")[1]?.toLowerCase() === name.toLowerCase());
      if (matches.length === 1) installation = installations.find((i) => i.id === matches[0]!.installationId);
      else if (matches.length > 1) return { ok: false, error: `repository name ${name} is ambiguous; use owner/name` };
    }
    if (!installation) {
      const owners = installations.map((i) => i.accountLogin).sort().join(", ");
      return {
        ok: false,
        error: `${repo} is not in a GitHub account connected to this organization (connected: ${owners}); install the OpenComputer GitHub App there`,
      };
    }
    chosen.add(installation.id);
    names.push(name);
  }
  if (chosen.size > 1) {
    return { ok: false, error: `repositories ${wanted.join(", ")} belong to different GitHub accounts; ask for one account's at a time` };
  }
  return { ok: true, installationId: [...chosen][0]!, repositories: [...new Set(names)].sort() };
}

/**
 * A published bot's token: the repositories asked for that are also its `rows`, or all its rows when none is named.
 * One token has the same rights to all it covers. A named ask writes when the bot may write to each it named, and only
 * reads otherwise. An ask that names none (`gh`) is for those the bot may write to, when there are any.
 * Never an installation unnarrowed. By id: a name is only how the bot says which of its rows it means, so an old name
 * still reaches the repository that had it. A name off its rows is left out; with none left there is no token.
 */
export function selectBotTokenTarget(
  repos: string[] | undefined,
  rows: readonly (BotRepository & { rights: RepositoryRights })[],
  installations: ComputerInstallation[],
  repositories: ComputerRepository[],
): { ok: true; installationId: string; repositoryIds: number[]; rights: RepositoryRights } | { ok: false; error: string } {
  const accounts = new Map(installations.map((installation) => [installation.id, installation.accountLogin]));
  const reachable = rows.flatMap((row) => {
    // One with rights this version does not know is as one it was not given.
    if (row.rights !== "read" && row.rights !== "write") return [];
    const listed = repositories.find((r) => r.id === row.id && accounts.has(r.installationId));
    return listed ? [{ id: row.id, rights: row.rights, installationId: listed.installationId, now: listed.fullName.toLowerCase(), seen: row.fullName.toLowerCase() }] : [];
  });
  const wanted = [...new Set((repos ?? []).map((repo) => repo.trim().replace(/\.git$/, "").toLowerCase()).filter(Boolean))];
  const named = (repo: string) => {
    const has = (fullName: string) => (repo.includes("/") ? fullName === repo : fullName.split("/")[1] === repo);
    const current = reachable.filter((r) => has(r.now));
    return current.length ? current : reachable.filter((r) => has(r.seen));
  };
  const writable = reachable.filter((r) => r.rights === "write");
  let chosen = writable.length ? writable : reachable;
  if (wanted.length) {
    const matches = wanted.map(named);
    const ambiguous = matches.findIndex((match) => match.length > 1);
    if (ambiguous >= 0) return { ok: false, error: `repository name ${wanted[ambiguous]} is ambiguous; use owner/name` };
    chosen = matches.flat();
  }
  if (!chosen.length) return { ok: false, error: wanted.length ? `This bot was not given ${wanted.join(", ")}.` : "This bot was given no repository." };
  const from = [...new Set(chosen.map((r) => r.installationId))].sort((a, b) => accounts.get(a)!.localeCompare(accounts.get(b)!));
  if (wanted.length && from.length > 1) {
    return { ok: false, error: `repositories ${wanted.join(", ")} belong to different GitHub accounts; ask for one account's at a time` };
  }
  return {
    ok: true,
    installationId: from[0]!,
    repositoryIds: [...new Set(chosen.filter((r) => r.installationId === from[0]).map((r) => r.id))].sort((a, b) => a - b),
    rights: chosen.every((r) => r.rights === "write") ? "write" : "read",
  };
}

/** At most this many repositories are listed on the computer, the most recently pushed. */
export const DEFINITION_REPO_LIMIT = 100;
/** The most recently pushed repositories are cloned eagerly, in the background; the rest when a session checks them out. */
export const EAGER_REPO_COUNT = 3;

/**
 * The organization's workspace definition for `welcome` (calvin
 * WorkspaceDefinition, the shape of definitions/opencomputer.json): one repo
 * per accessible, unarchived repository; names that clash across owners
 * become `owner-name`. No setup commands. The root AGENTS.md is Calvin's
 * generic one for customer computers.
 *
 * Cloning (Calvin work 056): no session waits on a clone. The EAGER_REPO_COUNT
 * most recently pushed are cloned in the background as soon as the computer
 * gets the definition (GitHub connected), usually before the first mention;
 * the rest are `lazy`, cloned when a session checks them out. Description,
 * language and last push go to the repository index in each session's
 * AGENTS.md, so the model knows every repository without a clone.
 *
 * `knowledge` (`owner/name`, any case): the organization's knowledge
 * repository (work tracking, design 3.1), marked `role: "knowledge"`. It is
 * always listed and cloned eagerly, outside the cut and the eager count: the
 * host installs its hooks and every session's AGENTS.md names it.
 *
 * `memory`: the clone URL of the organization's memory repository (work 170),
 * listed last as `memory` (`opencomputer-memory` if a GitHub repository took
 * that name), `role: "memory"`, eager.
 */
export function workspaceDefinition(
  name: string,
  repositories: ComputerRepository[],
  knowledge?: string,
  memory?: string,
): WorkspaceDefinition {
  const isKnowledge = (repository: ComputerRepository) => !!knowledge && repository.fullName.toLowerCase() === knowledge.toLowerCase();
  const usable = repositories.filter((repository) => !repository.archived && /^[^/]+\/[^/]+$/.test(repository.fullName));
  const byPush = usable
    .filter((repository) => !isKnowledge(repository))
    // By push day, then name: the eager set and the cut stay put through a day of pushes (each change re-sends the definition).
    .sort((a, b) => pushDay(b).localeCompare(pushDay(a)) || a.fullName.localeCompare(b.fullName))
    .slice(0, DEFINITION_REPO_LIMIT);
  const eager = new Set(byPush.slice(0, EAGER_REPO_COUNT).map((repository) => repository.fullName));
  const chosen = usable.find(isKnowledge);
  if (chosen) eager.add(chosen.fullName);
  const live = [...byPush, ...(chosen ? [chosen] : [])].sort((a, b) => a.fullName.localeCompare(b.fullName));
  const counts = new Map<string, number>();
  for (const repository of live) {
    const repoName = repository.fullName.split("/")[1]!.toLowerCase();
    counts.set(repoName, (counts.get(repoName) ?? 0) + 1);
  }
  const repos: WorkspaceRepo[] = live.map((repository) => {
    const [owner, repoName] = repository.fullName.split("/") as [string, string];
    const clash = (counts.get(repoName.toLowerCase()) ?? 0) > 1;
    return {
      name: sanitizeRepoName(clash ? `${owner}-${repoName}` : repoName),
      remote: `https://github.com/${owner}/${repoName}`,
      ...(repository.defaultBranch ? { branch: repository.defaultBranch } : {}),
      ...(eager.has(repository.fullName) ? {} : { clone: "lazy" as const }),
      ...(repository === chosen ? { role: "knowledge" as const } : {}),
      ...(repository.description ? { description: repository.description } : {}),
      ...(repository.language ? { language: repository.language } : {}),
      // The day only: the definition changes (and the computer runs housekeeping) once a day per repository, not per push.
      ...(repository.pushedAt ? { pushedAt: pushDay(repository) } : {}),
    };
  });
  if (memory) {
    const taken = repos.some((repo) => repo.name.toLowerCase() === "memory");
    repos.push({ name: taken ? "opencomputer-memory" : "memory", remote: memory, branch: "main", role: "memory" });
  }
  return {
    name: sanitizeRepoName(name) || "organization",
    about: "Your organization's repositories, from the GitHub accounts connected to OpenComputer.",
    repos,
    rootFiles: { "AGENTS.md": "computer/AGENTS.md" },
  };
}

/** As many repositories as one GitHub token can name; the host refuses a bot's session with more. */
const BOT_REPO_LIMIT = 500;

/**
 * A published bot's `rows` as its sessions' frames list them. The remote is the name GitHub gives the row's id now: a name
 * the repository once had may be a stranger's today. So one that `listed` lacks is left out, and one renamed on GitHub is
 * cloned again; the host removes the clone it had in both cases.
 */
export function botWorkspaceRepos(rows: readonly BotRepositoryRow[], listed: readonly ComputerRepository[]): PublishedBot["repos"] {
  const byId = new Map(listed.map((repository) => [repository.id, repository]));
  return rows.slice(0, BOT_REPO_LIMIT).flatMap(({ id, folder }) => {
    const now = byId.get(id);
    return now ? [{ name: folder, remote: `https://github.com/${now.fullName}`, ...(now.defaultBranch ? { branch: now.defaultBranch } : {}) }] : [];
  });
}

/** What a bot's clone of `repository` is named: none of `taken` (lower case), as some disks do not tell case apart. */
export function repositoryFolder({ id, fullName }: BotRepository, taken: ReadonlySet<string>): string {
  const [owner, repoName] = fullName.split("/") as [string, string];
  // GitHub takes a name such as `_`, of which nothing is left.
  const options = [repoName, `${owner}-${repoName}`, `repository-${id}`].map(sanitizeRepoName).filter(Boolean);
  for (let n = 2; ; n += 1) {
    const free = options.find((option) => !taken.has(option.toLowerCase()));
    if (free) return free;
    options.push(`repository-${id}-${n}`);
  }
}

const pushDay = (repository: ComputerRepository) => repository.pushedAt?.slice(0, 10) ?? "";

/** Calvin's repo names: `^[A-Za-z0-9][A-Za-z0-9._-]*$`. */
function sanitizeRepoName(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[^A-Za-z0-9]+/, "");
}
