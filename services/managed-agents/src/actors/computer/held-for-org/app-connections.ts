/**
 * Work 080 in the app: a thread started off Slack asks for a connection with an
 * ask of kind `connection` (the runner's), and the app answers it here. The
 * signed-in person picks one of their own connections and grants it to this
 * thread or to all their threads; the runner is told, and the ask closes when
 * the app's next message reaches the agent.
 *
 * A grant for all their threads names the person as Slack grants do: their
 * Slack user once `!link`ed, so their Slack threads see it too, else their
 * dashboard user. A session's owner is matched under both (grantOwnerIds).
 */

import type { OwnComputerConnection } from "../../../protocol.js";
import type { ApiReply, ApiRequest, ConnectionsApiOp, ConnectionToAsk } from "../contract.js";

export type { ConnectionsApiOp };
import { CONNECTION_SERVICES, type GrantableConnection, type GrantScope, isService } from "./connections.js";
import { serviceName } from "../../../connections/service-name.js";
import { slackOwner } from "./connection-links.js";

export const isConnectionsApiOp = (op: { op: string }): op is ConnectionsApiOp => op.op.startsWith("connections.session.");

/** A session's row, as these need it. */
export interface GrantRow {
  key: string;
  ownerId: string | null;
  ownerUserId: string | null;
}

export interface AppConnectionDeps {
  row(sessionId: string): GrantRow | undefined;
  /** The dashboard user behind a member id. */
  userOf(member: string): string | null;
  /** The Slack user a member `!link`ed, if any. */
  slackOf(member: string): string | undefined;
  grantable(ownerUserId: string, service: string): Promise<GrantableConnection[]>;
  /** The owners' connections, each with where it is granted. */
  owned(ownerUserIds: string[]): Promise<OwnComputerConnection[]>;
  grant(input: { connectionId: string; ownerUserId: string; scope: GrantScope; subject: string; grantedBy: string }): Promise<void>;
  /** Tell the session's runner (if one runs) that `service` was granted. */
  granted(sessionKey: string, service: string): void;
}

/** The identities a user-scope grant may name for a session's owner: their Slack user, then their dashboard user. */
export function grantOwnerIds(
  row: { ownerId: string | null; ownerUserId: string | null },
  userOf: (member: string) => string | null,
  slackOf: (member: string) => string | undefined,
): string[] {
  const slack = row.ownerId ?? (row.ownerUserId ? slackOf(row.ownerUserId) : undefined);
  const dashboard = row.ownerUserId ? userOf(row.ownerUserId) : null;
  return [...new Set([slack, dashboard].filter((id): id is string => Boolean(id)))];
}

const error = (status: number, code: string, message: string, extra?: Record<string, unknown>): ApiReply => ({
  status,
  error: { code, message, ...extra },
});

export class AppConnections {
  constructor(private readonly deps: AppConnectionDeps) {}

  async api(caller: ApiRequest, op: ConnectionsApiOp): Promise<ApiReply> {
    if (!isService(op.service)) return error(404, "not_found", `No such service; use one of ${CONNECTION_SERVICES.join(", ")}.`);
    const row = this.deps.row(op.sessionId);
    if (!row) return error(404, "session_not_found", "No such session.");
    const member = caller.principal.subject;
    const user = this.deps.userOf(member);
    if (!user) return error(403, "forbidden", "Only a signed-in person grants connections.", { reason: "no_dashboard_user" });
    const owner = row.ownerUserId === member;
    const scopes: GrantScope[] = owner ? ["session", "user"] : ["session"];
    const connections = await this.own(member, op.service);
    if (op.op === "connections.session.get") {
      return {
        status: 200,
        body: { service: op.service, name: serviceName(op.service), scopes, connections: connections.map(({ ownerUserId: _, ...c }) => c) },
      };
    }
    const body = op.body as { connectionId?: unknown; scope?: unknown } | null;
    if (!body || typeof body !== "object" || Array.isArray(body)) return error(400, "invalid_request", "The body must be a JSON object.", { field: "" });
    if (typeof body.connectionId !== "string" || !body.connectionId) return error(400, "invalid_request", "connectionId is a string.", { field: "connectionId" });
    const scope = body.scope ?? "session";
    if (scope !== "session" && scope !== "user") return error(400, "invalid_request", "scope is session or user.", { field: "scope" });
    if (!scopes.includes(scope)) {
      return error(403, "forbidden", "Only the thread's owner can grant it to all their threads; grant it to this thread.", { reason: "not_owner" });
    }
    const connection = connections.find((c) => c.id === body.connectionId);
    if (!connection) return error(404, "connection_not_found", "That connection is not yours, or can no longer be granted.");
    const subject = scope === "session" ? row.key : (this.deps.slackOf(member) ?? user);
    try {
      await this.deps.grant({ connectionId: connection.id, ownerUserId: connection.ownerUserId, scope, subject, grantedBy: member });
    } catch (e) {
      return error(409, "grant_failed", e instanceof Error ? e.message : "Could not grant it.");
    }
    console.log("computer_connection_granted", { service: op.service, scope, by: member, session: row.key, via: "app" });
    this.deps.granted(row.key, op.service);
    return { status: 200, body: { granted: { connectionId: connection.id, label: connection.label, service: op.service, scope } } };
  }

  /**
   * What a published bot would ask its owner for (design 031 5), of the owner's own connections: the one the bot it was
   * made from used last (`used`, the latest first), else their first. An account is never the agent's to name.
   */
  async toAsk(q: { member: string; service: string; bot: string; used: string[] }): Promise<ConnectionToAsk> {
    if (!isService(q.service)) return "no_service";
    const own = await this.own(q.member, q.service);
    if (!own.length) return "none";
    const granted = await this.deps.owned([...new Set(own.map((c) => c.ownerUserId))]);
    const given = new Set(granted.filter((c) => c.grants.some((g) => g.scope === "bot" && g.subject === q.bot)).map((c) => c.connectionId));
    if (own.some((c) => given.has(c.id))) return "given";
    const { ownerUserId: _, ...ask } = q.used.map((id) => own.find((c) => c.id === id)).find((c) => c !== undefined) ?? own[0]!;
    return ask;
  }

  /** Every id `member` holds connections under: their dashboard user, and their linked Slack user, whose connections are not adopted yet. */
  ownersOf(member: string): string[] {
    const user = this.deps.userOf(member);
    const slack = this.deps.slackOf(member);
    return [...(user ? [user] : []), ...(slack ? [slackOwner(slack)] : [])];
  }

  /** The caller's connections for a service: their dashboard user's, and their linked Slack user's not yet adopted. */
  private async own(member: string, service: string): Promise<Array<GrantableConnection & { ownerUserId: string }>> {
    const lists = await Promise.all(this.ownersOf(member).map(async (ownerUserId) => (await this.deps.grantable(ownerUserId, service)).map((c) => ({ ...c, ownerUserId }))));
    return lists.flat();
  }
}
