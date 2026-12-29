/**
 * Which of a session's grants count (design 032 §3). Worked out per connection: two accounts at one
 * connector that both reach a thread are both offered, and neither stands in for the other. Within
 * one connection the narrowest grant says what may be used, in the order the built-in services have
 * (../computer-grants.ts): the thread, the thread its schedule is on, its owner, everyone.
 *
 * Beneath a published bot only the grants made to it count (scope `bot`, design 031).
 */

import type { ComputerGrantAudience } from "../computer-grants.js";
import type { ConnectorGrant } from "./contract.js";

function distance(grant: ConnectorGrant, audience: ComputerGrantAudience): number | null {
  // Beneath a published bot, what it was given and nothing else; and nowhere else does that count.
  if (audience.bot || grant.scope === "bot") {
    return grant.scope === "bot" && audience.bot !== undefined && grant.subject === audience.bot ? 0 : null;
  }
  const names = (...subjects: Array<string | undefined>) => grant.subject !== "" && subjects.includes(grant.subject);
  switch (grant.scope) {
    case "session":
      if (names(audience.sessionKey, audience.sessionId)) return 0;
      return names(audience.scheduleKey, audience.scheduleId) ? 1 : null;
    case "user":
      return names(audience.ownerId, ...(audience.ownerIds ?? [])) ? 2 : null;
    case "everyone":
      return 3;
    default:
      return null;
  }
}

/** For each connection the session reaches, the grant it reaches it by. */
export function grantsInReach(grants: ConnectorGrant[], audience: ComputerGrantAudience): Map<string, ConnectorGrant> {
  const nearest = new Map<string, { grant: ConnectorGrant; at: number }>();
  for (const grant of grants) {
    const at = distance(grant, audience);
    if (at === null) continue;
    const have = nearest.get(grant.connectionId);
    if (!have || at < have.at) nearest.set(grant.connectionId, { grant, at });
  }
  return new Map([...nearest].map(([connectionId, { grant }]) => [connectionId, grant]));
}

/** Whether a grant gives this definition of this tool. */
export function gives(grant: ConnectorGrant, tool: { name: string; digest: string }): boolean {
  return !grant.tools || grant.tools.some((pin) => pin.name === tool.name && pin.digest === tool.digest);
}
