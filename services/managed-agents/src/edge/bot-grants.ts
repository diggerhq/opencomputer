// The connections a published bot was given (design 031 3.1), one list over the two tables an Account keeps them in: a
// built-in service's (`computer_service_attachments`) and a connector's (./connectors/store.ts).
//
// Invariants:
// - only a connection of the bot's owner is given (`owners`: every id they hold connections under). Who may ask for it
//   is the Org's to decide, before it calls;
// - an id is a connector's where the connector store has it, and a built-in service's otherwise.

import { serviceName } from "../connections/service-name.js";
import type { ComputerServiceAttachment } from "../protocol.js";
import type { ToolPin } from "./connectors/contract.js";
import type { ConnectorStore } from "./connectors/store.js";

export interface BotConnection {
  id: string;
  /** "Linear": all that whoever talks to the bot is told of it. */
  name: string;
  /** "Linear as Dana", for its owner. */
  label: string;
  /** A connector's: what the bot may call, each as it was approved. */
  tools?: ToolPin[];
  /** Whether it is connected now. */
  available: boolean;
  addedAt: string;
}

export type GiveRefusal = "not_found" | "not_connected" | "no_approved_tools" | "tool_not_approved" | "no_tools";

export interface GiveConnection {
  connectionId: string;
  owners: string[];
  bot: string;
  /** The member who gives it. */
  grantedBy: string;
  tools?: ToolPin[];
}

interface Services {
  listComputerServiceAttachments(): ComputerServiceAttachment[];
  grantComputerServiceConnection(input: { connectionId: string; scope: "bot"; subject: string; grantedBy: string }): unknown;
  revokeComputerServiceConnection(input: { connectionId: string; scope: "bot"; subject: string }): unknown;
  getConnectionForUser(connectionId: string, ownerUserId: string): unknown;
  /** Whether a connection can be used by a computer at all. */
  attachable(connectionId: string): boolean;
}

export class BotConnections {
  constructor(private readonly services: Services, private readonly connectors: ConnectorStore) {}

  of(bot: string): BotConnection[] {
    const given = (g: { scope: string; subject: string }) => g.scope === "bot" && g.subject === bot;
    const named = (name: string, account: string) => ({ name, label: `${name} as ${account}` });
    const services = this.services.listComputerServiceAttachments().filter(given).map((a) => ({
      id: a.connectionId,
      ...named(serviceName(a.service), a.connection.displayName ?? a.connection.label),
      available: a.connection.status === "connected",
      addedAt: a.createdAt,
    }));
    // One that is disconnected has none: disconnecting forgets its grants.
    const connectors = this.connectors.grants().filter(given).map((g) => {
      const connection = this.connectors.connection(g.connectionId)!;
      return {
        id: g.connectionId,
        ...named(this.connectors.connector(connection.connectorId)!.name, connection.account?.name ?? connection.label),
        tools: g.tools ?? [],
        available: true,
        addedAt: g.createdAt,
      };
    });
    return [...services, ...connectors];
  }

  give({ connectionId, owners, bot, grantedBy, tools }: GiveConnection): GiveRefusal | null {
    const connection = this.connectors.connection(connectionId);
    if (connection) {
      if (!owners.includes(connection.ownerUserId)) return "not_found";
      const out = this.connectors.grant({ connectionId, scope: "bot", subject: bot, grantedBy, ...(tools ? { tools } : {}) });
      return "refused" in out ? out.refused : null;
    }
    if (!owners.some((owner) => this.services.getConnectionForUser(connectionId, owner))) return "not_found";
    if (tools) return "no_tools";
    if (!this.services.attachable(connectionId)) return "not_connected";
    this.services.grantComputerServiceConnection({ connectionId, scope: "bot", subject: bot, grantedBy });
    return null;
  }

  take(bot: string, connectionId: string): void {
    this.connectors.revoke(connectionId, "bot", bot);
    this.services.revokeComputerServiceConnection({ connectionId, scope: "bot", subject: bot });
  }
}
