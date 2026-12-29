// Where Slack sends what a published bot's app hears (design 031, 6.2). The address is in the app's manifest, so it is
// there before the app is and cannot name it: it names the organization and the attempt, sealed. One that was made up
// does not open, so it reaches no organization's object, and no index from app to organization is kept.

import { seal, unseal } from "../../crypto/seal.js";

export interface BotAddress {
  org: string;
  attempt: string;
}

export const sealAddress = (a: BotAddress, key: string | undefined): Promise<string> => seal(`${a.org}\0${a.attempt}`, key, "bot-slack-address", "");

/** Null for one we did not make. */
export async function openAddress(token: string, key: string | undefined): Promise<BotAddress | null> {
  if (!key) return null;
  try {
    const [org, attempt, more] = (await unseal(token, key, "bot-slack-address", "")).split("\0");
    return org && attempt && more === undefined ? { org, attempt } : null;
  } catch {
    return null;
  }
}
