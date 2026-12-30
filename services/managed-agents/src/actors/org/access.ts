// A session's access, from Org's rows (spec 36.2, design 026 5.6).

import type { Access } from "../../auth/principal.js";
import type { Sql } from "../../durable/sql.js";
import { chainOf, childrenOf, readSession } from "./records.js";
import { sharedWith } from "./audience.js";
import { parse } from "./parse-json.js";
import { closedOf } from "./bot-state.js";
import { conversationsOf, isSelf } from "./conversations.js";

/**
 * A session's access as its SessionLog and its machine hold it, from the rows as they are now.
 * `agents`: every thread above it may write to it and read it; the threads directly under it may
 * write to it (a child tells its parent). `readers` also holds the people it is shared with.
 */
export function accessOf(sql: Sql, sessionId: string): Access | null {
  const s = readSession(sql, sessionId);
  if (!s) return null;
  const agents = new Set<string>();
  const chain = chainOf(sql, s);
  for (const up of chain.slice(1)) agents.add(`agent:${up.id}`);
  // What is beneath a bot is each of its conversations' to act on, as it is the bot's (design 028 5.1); another conversation is not.
  if (chain.length > 1 && chain.at(-2)!.conversation_key === null) for (const c of conversationsOf(sql, chain.at(-1)!)) agents.add(`agent:${c.id}`);
  const readers = [...agents, ...sharedWith(s)];
  if (s.role === "actor") readers.push(`user:${s.owner}`);
  // Its owner's actor, which acts as them and so reads nothing of a published bot's (design 031 2). Not pushed to the logs of threads from before it: they ask when it first reads them (session-log).
  else if (s.subject === null) for (const a of sql.exec<{ session_id: string }>("SELECT session_id FROM actor WHERE owner = ?", s.owner)) readers.push(`agent:${a.session_id}`);
  // The threads a message sent from here went to (org/actor.ts).
  for (const to of sql.exec<{ session_id: string }>("SELECT session_id FROM sent_from WHERE from_session = ?", sessionId)) readers.push(`agent:${to.session_id}`);
  // The threads where a person wrote a link to it (org/links.ts).
  for (const by of sql.exec<{ id: string }>("SELECT DISTINCT from_session AS id FROM link WHERE to_session = ? AND grants = 1", sessionId)) readers.push(`agent:${by.id}`);
  for (const child of childrenOf(sql, sessionId)) agents.add(`agent:${child.id}`);
  const writers = parse<"members" | string[]>(s.writers, "members");
  const closed = closedOf(sql, s);
  const version = sql.exec<{ version: number }>("SELECT version FROM meta WHERE k = 1")[0]!.version;
  return {
    owner: s.owner,
    audience: s.audience,
    writers: writers === "members" ? "members" : [...new Set([...writers, ...agents])],
    agents: [...agents],
    readers,
    machine: s.machine,
    revision: version,
    // Its log refuses a person's turn from when it holds this (design 028 4.1).
    ...(isSelf(s) ? { bot: true } : {}),
    ...(closed !== null ? { closed } : {}),
    ...(s.subject !== null ? { published: true } : {}),
  };
}
