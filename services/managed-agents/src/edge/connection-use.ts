import { orgOf, type ActorEnv } from "../actors/addresses.js";
import { USE_FRESH_MS } from "../actors/org/contract.js";
import { serviceName } from "../connections/service-name.js";
import type { Connection } from "../protocol.js";
import type { RequestIdentity } from "./auth.js";

/**
 * When this isolate last told Org of a session's use of a connection. A session may call in a loop, and Org is one
 * object for the whole organization: it hears of the same use once per `USE_FRESH_MS` from each isolate.
 */
const told = new Map<string, number>();
const TOLD_MAX = 5_000;

/** A connector's account is often called what the connector is; then the name once is enough. */
function asNamed(service: string, { displayName, label }: ConnectionCall["connection"]): string {
  const name = serviceName(service);
  const account = displayName ?? label;
  return account === name ? name : `${name} as ${account}`;
}

/** A call a computer session made through a connection, which the other side took. */
export interface ConnectionCall {
  /** A built-in service, or a connector's name. */
  service: string;
  connection: Pick<Connection, "id" | "label" | "displayName">;
}

/**
 * Where a successful call through a connection is observed, once per call, whether to a built-in service or a
 * connector's tool. It feeds the use summary of the bot the session is beneath (design 031 3.4). The audit of
 * connectors' calls (032 section 7) is not fed from here: it also holds the calls refused and those that never ended,
 * so the store writes its row when it admits the call (connectors/store.ts).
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
