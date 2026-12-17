// A session's access, from Org's rows (spec 36.2, 40.7).

import type { Access } from "../../auth/principal.js";
import type { Sql } from "../../durable/sql.js";
import { readSession } from "./records.js";
import { sharedWith } from "./audience.js";
import { parse } from "./parse-json.js";
import { agentTies, tieReads, tieWrites } from "./who-may.js";

/**
 * A session's access as its SessionLog and its machine hold it, from the rows as they are now.
 * `agents`: the agents tied to it (`agentTies`, the rows `reach` reads). The session that started it and
 * its track's agent may write and read; a track's agent may be written to by its threads. `readers` also
 * holds the people it is shared with.
 */
export function accessOf(sql: Sql, sessionId: string): Access | null {
  const s = readSession(sql, sessionId);
  if (!s) return null;
  const ties = agentTies(sql, s);
  const agents = [...ties].filter(([, tie]) => tieWrites(tie)).map(([id]) => `agent:${id}`);
  // A thread writes to its track's agent and does not read its log.
  const readers = [...[...ties].filter(([, tie]) => tieReads(tie)).map(([id]) => `agent:${id}`), ...sharedWith(s)];
  const writers = parse<"members" | string[]>(s.writers, "members");
  const version = sql.exec<{ version: number }>("SELECT version FROM meta WHERE k = 1")[0]!.version;
  return {
    owner: s.owner,
    audience: s.audience,
    writers: writers === "members" ? "members" : [...new Set([...writers, ...agents])],
    agents,
    readers,
    machine: s.machine,
    revision: version,
  };
}
