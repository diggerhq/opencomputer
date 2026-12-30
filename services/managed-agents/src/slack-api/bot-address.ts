// Where Slack and GitHub send what a published bot's own app hears (designs 031 6.2, 034 7), and the links by which its
// owner makes and installs it. The address is in the app's manifest, so it is there before the app is and cannot name
// it: it names the organization and the attempt, sealed. One that was made up does not open, so it reaches no
// organization's object, and no index from app to organization is kept.

import { seal, unseal } from "../crypto/seal.js";

/** Whose app: what was sealed for one does not open as the other's. */
export type AppAt = "slack" | "github";

export interface BotAddress {
  org: string;
  attempt: string;
}

export const sealAddress = (at: AppAt, a: BotAddress, key: string | undefined): Promise<string> => seal(`${a.org}\0${a.attempt}`, key, `bot-${at}-address`, "");

/** Null for one we did not make. */
export async function openAddress(at: AppAt, token: string, key: string | undefined): Promise<BotAddress | null> {
  if (!key) return null;
  try {
    const [org, attempt, more] = (await unseal(token, key, `bot-${at}-address`, "")).split("\0");
    return org && attempt && more === undefined ? { org, attempt } : null;
  } catch {
    return null;
  }
}

/** How long a link to create or install an app is good for. Each read of the bot's app by its owner makes a new one. */
const INSTALL_LINK_MS = 60 * 60_000;

/** What Slack or GitHub brings back (`state`): the attempt, who started it, and which return this is. */
export interface InstallLink extends BotAddress {
  bot: string;
  /** The member who was given the link: the only one whose return is taken. */
  by: string;
  /** The returns taken before it was made: once one more is, this link and any made beside it are spent. */
  returns: number;
}

export const sealInstallLink = (at: AppAt, l: InstallLink, key: string | undefined): Promise<string> =>
  seal(JSON.stringify([l.org, l.bot, l.attempt, l.by, l.returns, Date.now() + INSTALL_LINK_MS]), key, `bot-${at}-install`, "");

/** Null for one we did not make, and for one that is past its time. */
export async function openInstallLink(at: AppAt, state: string, key: string | undefined): Promise<InstallLink | null> {
  if (!key) return null;
  try {
    const [org, bot, attempt, by, returns, until] = JSON.parse(await unseal(state, key, `bot-${at}-install`, "")) as [string, string, string, string, number, number];
    return until > Date.now() ? { org, bot, attempt, by, returns } : null;
  } catch {
    return null;
  }
}
