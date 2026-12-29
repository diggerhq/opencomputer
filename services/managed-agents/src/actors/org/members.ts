// Who of some people is a member of the organization. The edge holds the memberships; Org hears of those who sign in, and
// so could not tell a member who never has from an id that is nobody's. Signed as a key is asked for (opencomputer-key.ts).

import { hmacSha256Hex } from "../../edge/runtime-usage.js";

export const MEMBERS_PATH = "/internal/members";
const TIMEOUT_MS = 10_000;

/** Where the edge is, and the secret it knows this gateway by. */
export interface MembersEnv {
  OPENCOMPUTER_APP_URL?: string;
  OC_MANAGED_CRED_HMAC_SECRET?: string;
}

/**
 * Those of `people` (member ids) who are members now. Throws when the edge does not answer.
 *
 * null where this gateway has no edge to ask, as one self-hosted without a public address: they are let in unchecked.
 * That opens the bot to nobody else, since who calls is known from their own sign-in or key, of this organization, and an
 * id that is no member's is no caller's. What is lost is that a mistyped id is told.
 */
export async function membersAmong(env: MembersEnv, org: string, people: string[], fetcher: typeof fetch = fetch): Promise<string[] | null> {
  if (!env.OPENCOMPUTER_APP_URL || !env.OC_MANAGED_CRED_HMAC_SECRET) return null;
  const body = JSON.stringify({ org_id: org, members: people });
  const timestamp = String(Math.floor(Date.now() / 1_000));
  const response = await fetcher(new URL(MEMBERS_PATH, env.OPENCOMPUTER_APP_URL), {
    method: "POST",
    headers: { "content-type": "application/json", "X-Timestamp": timestamp, "X-Signature": await hmacSha256Hex(env.OC_MANAGED_CRED_HMAC_SECRET, `${timestamp}.${body}`) },
    body,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`The members were not read (${response.status})`);
  const { members } = (await response.json()) as { members?: unknown };
  if (!Array.isArray(members)) throw new Error("The members were not read");
  return members as string[];
}
