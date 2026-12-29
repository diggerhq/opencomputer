// The organization's workspace definition: the repositories a host clones.

/** One repository of a workspace definition (calvin `WorkspaceRepo`). */
export interface WorkspaceRepo {
  name: string;
  /** HTTPS clone URL, no credentials. */
  remote: string;
  branch?: string;
  /**
   * Calvin work 056: `lazy` is cloned only when a session checks it out
   * (`checkout_repo`); `eager` (the default) in the background. Older hosts
   * ignore it and the metadata below, which feeds the fork's repository index.
   */
  clone?: "eager" | "lazy";
  /**
   * Work tracking: the organization's knowledge repository, at most one per
   * definition. The host clones it eagerly, installs its git hooks (Session
   * trailer, unique item numbers) and names it in each fork's AGENTS.md. Older
   * hosts ignore it and treat it as any other eager repository.
   *
   * `memory` (work 170): the organization's memory repository on Code.Storage,
   * at most one. The host clones it eagerly, fetches it with the helper's
   * `memory-repo` credential, leaves it out of the repository index and
   * inlines its MEMORY.md in each fork's AGENTS.md. Older hosts treat it as an
   * eager repository whose clone fails (no GitHub token for it).
   */
  role?: "knowledge" | "memory";
  description?: string;
  language?: string;
  pushedAt?: string;
}

/** The published bot a session runs as, and every repository it may have (`PublishedBot9`, computer/contracts/host/frames.ts). */
export interface PublishedBot {
  id: string;
  /**
   * Which `repos` this is: when the list last changed (ms since the epoch), and always more than the last. The host follows
   * none older than one it has seen, and refuses a new one over a minute ahead of its clock.
   */
  revision: number;
  /** In any order. */
  repos: Pick<WorkspaceRepo, "name" | "remote" | "branch">[];
}

/**
 * The organization's workspace definition, sent in `welcome` (calvin
 * `WorkspaceDefinition`, the shape of definitions/opencomputer.json). The host
 * uses it instead of SP_DEFINITION; absent means "no change".
 */
export interface WorkspaceDefinition {
  name?: string;
  about?: string;
  repos: WorkspaceRepo[];
  /** Workspace-root path → source path relative to the release's definitions/ directory. */
  rootFiles?: Record<string, string>;
}
