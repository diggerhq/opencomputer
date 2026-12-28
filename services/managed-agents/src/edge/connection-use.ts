import { orgOf, type ActorEnv } from "../actors/addresses.js";
import { serviceName } from "../actors/computer/held-for-org/connections.js";
import { USE_FRESH_MS } from "../actors/org/bot-uses.js";
import type { Connection } from "../protocol.js";
import type { RequestIdentity } from "./auth.js";

/**
 * When this isolate last told Org of a session's use of a connection. A session may call in a loop, and Org is one
 * object for the whole organization: it hears of the same use once per `USE_FRESH_MS` from each isolate.
 */
const told = new Map<string, number>();
const TOLD_MAX = 5_000;

const asNamed = (service: string, c: Connection): string => `${serviceName(service)} as ${c.displayName ?? c.label}`;

/** A call a computer session made through a connection, which the other side took. */
export interface ConnectionCall {
  service: string;
  connection: Connection;
}

/**
 * Where a successful call through a connection is observed, once per call. Today it feeds the use summary of the bot the
 * session is beneath (design 031 3.4); an audit of each call (032 section 7) is to be fed from here too, before
 * the summary leaves out what it has just heard.
 * For `waitUntil`: it never rejects, and the call it is about has been answered. A record that fails is
 * lost until the session's next call.
 */
export async function connectionCallSucceeded(env: unknown, identity: RequestIdentity, { service, connection }: ConnectionCall): Promise<void> {
  const session = identity.sessionKey;
  const actors = env as Partial<ActorEnv>;
  if (!session || !actors.ORGS) return;
  const key = `${identity.accountId}\n${session}\n${connection.id}`;
  const now = Date.now();
  if (now - (told.get(key) ?? 0) < USE_FRESH_MS) return;
  if (told.size >= TOLD_MAX) told.clear();
  told.set(key, now);
  try {
    await orgOf(actors as ActorEnv, identity.accountId).recordUses(session, [{ kind: "connection", id: connection.id, operation: "call", label: asNamed(service, connection) }]);
  } catch (error) {
    told.delete(key);
    console.warn(JSON.stringify({ level: "warn", event: "bot.use_record_failed", kind: "connection", message: error instanceof Error ? error.message : String(error) }));
  }
}
