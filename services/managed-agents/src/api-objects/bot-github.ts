// A published bot's own GitHub App, as the API says it (design 034, section 5).

export type BotGitHubState = "none" | "awaiting_creation" | "awaiting_install" | "active" | "suspended" | "failed";

/** Why the app does not act for the bot, as a code and in a person's words. */
export interface BotGitHubFailure {
  code: "expired" | "other_account" | "no_webhook_secret" | "removed_on_github" | "key_rejected";
  message: string;
}

export interface BotGitHubApp {
  id: number;
  slug: string;
  name: string;
  /** Its settings on GitHub, where whoever it belongs to changes or deletes it. */
  url: string;
}

export interface BotGitHub {
  id?: string;
  /** `none`: the bot acts as OpenComputer. */
  state: BotGitHubState;
  /** When it came to this state. */
  since?: string;
  /** The GitHub account it is for. In every other one the bot acts as OpenComputer. */
  account?: { id: number; login: string };
  app?: BotGitHubApp;
  /** Who GitHub says did it. */
  actor?: string;
  /** To the bot's owner, while the app is still to be created: our page, which sends them on to GitHub. */
  createUrl?: string;
  /** To the bot's owner, while the app is still to be installed. */
  installUrl?: string;
  failure?: BotGitHubFailure;
}

/** What is left on GitHub of an app that was removed here. */
export interface BotGitHubLeft {
  removed: true;
  /** `uninstalled`: it is installed nowhere. `pending`: GitHub did not answer, and is asked again. `manual`: GitHub did not let us, so a person has to. */
  github: "uninstalled" | "pending" | "manual";
  /** The registration, which is the customer's and stays until they delete it. */
  app?: BotGitHubApp;
  message?: string;
}
