/**
 * Where a built-in service's account works, over the same grants routes as a connector's (design 032 §7). These grants
 * are the ones people make in a thread or in Slack, so they are stored as those are: a person under their linked Slack
 * user when they have one, a thread under its runner key. The API says neither: a person is their user id and a thread
 * its `cs_` id.
 */

import { isSessionId } from "../../ids/session-ids.js";
import type { ComputerGrantScope, ComputerServiceAttachment, Connection } from "../../protocol.js";
import { attachmentsInReach, type ComputerGrantAudience } from "../computer-grants.js";
import type { ConnectorGrant } from "./contract.js";

/** What this needs of the account. */
export interface ServiceConnections {
  getConnection(id: string): Promise<Connection | null>;
  listComputerServiceAttachments(service?: string, connectionId?: string): Promise<ComputerServiceAttachment[]>;
  /** Whether the connection is connected and of a service that can be granted. */
  computerMayBeGranted(connectionId: string): Promise<boolean>;
  grantComputerServiceConnection(input: { connectionId: string; scope: ComputerGrantScope; subject: string; grantedBy: string }): Promise<unknown>;
  revokeComputerServiceConnection(input: { connectionId: string; scope: ComputerGrantScope; subject: string }): Promise<number>;
}

interface Names {
  threadAudience: (sessionId: string) => Promise<ComputerGrantAudience | null>;
  threadNames: (sessionId: string) => Promise<string[]>;
  grantorNames: (userId: string) => Promise<string[]>;
}

export type GrantedService = Pick<Connection, "id" | "ownerUserId">;
type ServiceGrant = Omit<ConnectorGrant, "connectionId" | "ownerUserId">;

export class ServiceGrants {
  constructor(
    private readonly account: ServiceConnections,
    private readonly names: Names,
  ) {}

  async connection(id: string): Promise<GrantedService | null> {
    const connection = await this.account.getConnection(id);
    return connection?.kind === "tool" ? { id: connection.id, ownerUserId: connection.ownerUserId } : null;
  }

  /** A page in the order they were first made; only its own threads' names are asked for. */
  async list(service: GrantedService, after: number, limit: number): Promise<{ grants: ServiceGrant[]; after: number | null }> {
    const stored = await this.#stored(service.id);
    const end = after + limit;
    return { grants: await this.#shown(service, stored.slice(after, end)), after: end < stored.length ? end : null };
  }

  /** `ownerNames`: the connection's owner's, who is the one that grants. Null when the account cannot be granted now. */
  async grant(service: GrantedService, scope: ComputerGrantScope, subject: string, ownerNames: string[]): Promise<ServiceGrant | null> {
    const [name = subject, ...others] = scope === "user" ? ownerNames : [subject];
    if (!(await this.account.computerMayBeGranted(service.id))) return null;
    await this.account.grantComputerServiceConnection({ connectionId: service.id, scope, subject: name, grantedBy: service.ownerUserId });
    // Under two names one account would be offered twice.
    for (const other of others) await this.account.revokeComputerServiceConnection({ connectionId: service.id, scope, subject: other });
    const stored = (await this.#stored(service.id)).filter((grant) => grant.scope === scope && (scope === "everyone" || grant.subject === name));
    return (await this.#shown(service, stored))[0] ?? null;
  }

  /** What is left, for a thread what still reaches it; null when there was no such grant. */
  async revoke(service: GrantedService, scope: ComputerGrantScope, subject: string): Promise<ServiceGrant[] | null> {
    const names = scope === "session" ? await this.names.threadNames(subject)
      : scope === "user" && subject === service.ownerUserId ? await this.names.grantorNames(subject)
      : [scope === "everyone" ? "" : subject];
    let revoked = 0;
    for (const name of names) revoked += await this.account.revokeComputerServiceConnection({ connectionId: service.id, scope, subject: name });
    if (revoked === 0) return null;
    const left = await this.#stored(service.id);
    if (scope !== "session") return this.#shown(service, left);
    const thread = await this.names.threadAudience(subject);
    return thread ? this.#shown(service, attachmentsInReach(left, thread)) : [];
  }

  async #stored(connectionId: string): Promise<ComputerServiceAttachment[]> {
    const stored = await this.account.listComputerServiceAttachments(undefined, connectionId);
    return stored.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async #shown(service: GrantedService, grants: ComputerServiceAttachment[]): Promise<ServiceGrant[]> {
    // Not known now, a person's grant is shown under the name it is stored by.
    const owner = grants.some((grant) => grant.scope === "user") ? await this.names.grantorNames(service.ownerUserId).catch((error) => {
      console.warn(JSON.stringify({ level: "warn", event: "computer.grantor_names_failed", message: String(error) }));
      return [];
    }) : [];
    return Promise.all(
      grants.map(async ({ scope, subject, grantedBy, createdAt, updatedAt }) => {
        const named = scope === "user" && owner.includes(subject) ? service.ownerUserId
          : scope === "session" && !isSessionId(subject) ? ((await this.names.threadNames(subject)).find(isSessionId) ?? subject)
          : subject;
        return { scope, subject: named, grantedBy, createdAt, updatedAt };
      }),
    );
  }
}
