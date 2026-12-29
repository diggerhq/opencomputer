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
 *
 * A connector's id (design 032) stands where a service's name does. Two things differ, since its grants are also made and
 * listed at `/v1/connections/{id}/grants`: they name the thread by its public id and the person by their dashboard user,
 * and only the thread's owner makes one, for a connection of somebody else's does not reach a thread.
 */

import type { OwnComputerConnection } from "../../../protocol.js";
import type { ConnectorToAsk } from "../../../edge/bot-grants.js";
import type { ApiReply, ApiRequest, AskableConnection, ConnectionsApiOp, ConnectionToAsk } from "../contract.js";

export type { ConnectionsApiOp };
import { CONNECTION_SERVICES, type GrantableConnection, type GrantScope, isService } from "./connections.js";
import { serviceCalled } from "../../../../../../computer/contracts/service-called.js";
import { plainName } from "../../../../../../computer/contracts/plain-name.js";
import { isConnectorId, serviceName } from "../../../connections/service-name.js";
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
  /** A connector's name; null when there is no such connector. */
  connectorName(id: string): Promise<string | null>;
  grantable(ownerUserId: string, service: string): Promise<GrantableConnection[]>;
  /** The owners' connections, each with where it is granted. */
  owned(ownerUserIds: string[]): Promise<OwnComputerConnection[]>;
  /** The connector a published bot's agent named, and what of the owners' could be given for it; null when none is called that. */
  connectorToAsk(q: { wanted: string; owners: string[]; bot: string }): Promise<ConnectorToAsk | null>;
  grant(input: { connectionId: string; ownerUserId: string; scope: GrantScope; subject: string; grantedBy: string }): Promise<void>;
  /** Tell the session's runner (if one runs) that `service`, or a connector's id, was granted. */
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
    const connector = isConnectorId(op.service);
    const name = connector ? await this.deps.connectorName(op.service) : isService(op.service) ? serviceName(op.service) : null;
    if (name === null) {
      return error(404, "not_found", connector ? "No such connector." : `No such service; use a connector's id or one of ${CONNECTION_SERVICES.join(", ")}.`);
    }
    const row = this.deps.row(op.sessionId);
    if (!row) return error(404, "session_not_found", "No such session.");
    const member = caller.principal.subject;
    const user = this.deps.userOf(member);
    if (!user) return error(403, "forbidden", "Only a signed-in person grants connections.", { reason: "no_dashboard_user" });
    const owner = row.ownerUserId === member || (connector && row.ownerId !== null && this.deps.slackOf(member) === row.ownerId);
    const scopes: GrantScope[] = owner ? ["session", "user"] : connector ? [] : ["session"];
    const connections = connector && !owner ? [] : await this.own(member, op.service);
    if (op.op === "connections.session.get") {
      return {
        status: 200,
        // The app puts the name in a message to the agent, and any member chose a connector's.
        body: { service: op.service, name: connector ? plainName(name) || "connector" : name, scopes, connections: connections.map(({ ownerUserId: _, ...c }) => c) },
      };
    }
    const body = op.body as { connectionId?: unknown; scope?: unknown } | null;
    if (!body || typeof body !== "object" || Array.isArray(body)) return error(400, "invalid_request", "The body must be a JSON object.", { field: "" });
    if (typeof body.connectionId !== "string" || !body.connectionId) return error(400, "invalid_request", "connectionId is a string.", { field: "connectionId" });
    const scope = body.scope ?? "session";
    if (scope !== "session" && scope !== "user") return error(400, "invalid_request", "scope is session or user.", { field: "scope" });
    if (!scopes.includes(scope)) {
      const why = connector ? "Only the thread's owner can give it a connector." : "Only the thread's owner can grant it to all their threads; grant it to this thread.";
      return error(403, "forbidden", why, { reason: "not_owner" });
    }
    const connection = connections.find((c) => c.id === body.connectionId);
    if (!connection) return error(404, "connection_not_found", "That connection is not yours, or can no longer be granted.");
    const [thread, person, grantedBy] = connector ? [op.sessionId, user, user] : [row.key, this.deps.slackOf(member) ?? user, member];
    try {
      await this.deps.grant({ connectionId: connection.id, ownerUserId: connection.ownerUserId, scope, subject: scope === "session" ? thread : person, grantedBy });
    } catch (e) {
      return error(409, "grant_failed", e instanceof Error ? e.message : "Could not grant it.");
    }
    console.log("computer_connection_granted", { service: op.service, scope, by: member, session: row.key, via: "app" });
    this.deps.granted(row.key, op.service);
    return { status: 200, body: { granted: { connectionId: connection.id, label: connection.label, service: op.service, scope } } };
  }

  /**
   * What a published bot would ask its owner for (design 031 5), of the owner's own connections: the one the bot it was
   * made from used last (`used`, the latest first), else their first. An account is never the agent's to name. A built-in
   * service's name is never read as a connector's (`serviceCalled`).
   */
  async toAsk(q: { member: string; service: string; bot: string; used: string[] }): Promise<ConnectionToAsk> {
    const pick = <C extends { id: string }>(own: C[]) => q.used.map((id) => own.find((c) => c.id === id)).find((c) => c !== undefined) ?? own[0]!;
    const service = serviceCalled(q.service);
    if (!service) {
      const connector = await this.deps.connectorToAsk({ wanted: q.service, owners: this.ownersOf(q.member), bot: q.bot });
      if (!connector) return "no_service";
      if (connector.given || !connector.own.length) return { name: connector.name, connector: true, found: connector.given ? "given" : "none" };
      // Of several with one name, however each is written, what the owner reads is the one picked.
      const { name, ...found } = pick(connector.own);
      return { name, connector: true, found };
    }
    const answer = (found: AskableConnection | "given" | "none"): ConnectionToAsk => ({ name: serviceName(service), connector: false, found });
    const own = await this.own(q.member, service);
    if (!own.length) return answer("none");
    const granted = await this.deps.owned([...new Set(own.map((c) => c.ownerUserId))]);
    const given = new Set(granted.filter((c) => c.grants.some((g) => g.scope === "bot" && g.subject === q.bot)).map((c) => c.connectionId));
    if (own.some((c) => given.has(c.id))) return answer("given");
    const { ownerUserId: _, ...ask } = pick(own);
    return answer(ask);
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
