// A published bot's own GitHub App, as the API says it (design 034, section 5).

/** Why the app does not act for the bot, as a code and in a person's words. */
export interface BotGitHubFailure {
  code: "expired" | "other_account" | "not_as_asked" | "no_webhook_secret" | "removed_on_github" | "key_rejected";
  message: string;
}

export interface BotGitHubApp {
  id: number;
  slug: string;
  name: string;
  /** Where whoever it belongs to changes or deletes it, on GitHub. */
  settingsUrl: string;
}

interface Attempt {
  id: string;
  /** When it came to this state. */
  since: string;
  /** The GitHub account it is for. In every other one the bot acts as OpenComputer. */
  account: { id: number; login: string };
}

export type BotGitHub =
  /** The bot acts as OpenComputer. */
  | { state: "none" }
  /** `createUrl`: to the bot's owner, our page, which sends them on to GitHub. */
  | (Attempt & { state: "awaiting_creation"; createUrl?: string })
  /** `installUrl`: to the bot's owner. */
  | (Attempt & { state: "awaiting_install"; app: BotGitHubApp; installUrl?: string })
  | (Attempt & { state: "active" | "suspended"; app: BotGitHubApp })
  /** `app`: where GitHub handed one over. */
  | (Attempt & { state: "failed"; failure: BotGitHubFailure; app?: BotGitHubApp });

export type BotGitHubState = BotGitHub["state"];

/** What is left on GitHub of an app that was removed here. */
export interface BotGitHubLeft {
  removed: true;
  /**
   * `uninstalled`: GitHub says it is installed nowhere. `pending`: GitHub did not answer, and is asked again. `manual`:
   * GitHub did not let us, so a person has to. `none`: we had no app to uninstall; `message` says so of one that may be on GitHub.
   */
  github: "uninstalled" | "pending" | "manual" | "none";
  /** The registration, which is the customer's and stays until they delete it. */
  app?: BotGitHubApp;
  message?: string;
}
