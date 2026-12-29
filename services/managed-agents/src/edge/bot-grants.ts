// The connections a published bot was given (design 031 3.1), one list over the two tables an Account keeps them in: a
// built-in service's (`computer_service_attachments`) and a connector's (./connectors/store.ts).
//
// Invariants:
// - only a connection of the bot's owner is given (`owners`: every id they hold connections under). Who may ask for it
//   is the Org's to decide, before it calls;
// - what may be given is asked in one place (`refusal`), for a check that writes nothing and for the write itself;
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

/** Of several that are to be given together, the first that would not be, and why. */
export interface NotGivable {
  connectionId: string;
  refused: GiveRefusal | "same_account";
}

interface Services {
  listComputerServiceAttachments(): ComputerServiceAttachment[];
  grantComputerServiceConnection(input: { connectionId: string; scope: "bot"; subject: string; grantedBy: string }): unknown;
  revokeComputerServiceConnection(input: { connectionId: string; scope: "bot"; subject: string }): unknown;
  getConnectionForUser(connectionId: string, ownerUserId: string): unknown;
  /** The account a connection is to, as a computer uses it: of two that are to one, a bot has the later. Null: no computer can use it. */
  accountOf(connectionId: string): string | null;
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

  give(give: GiveConnection): GiveRefusal | null {
    const refused = this.refusal(give);
    if (refused) return refused;
    const { connectionId, bot, grantedBy, tools } = give;
    const to = { connectionId, scope: "bot" as const, subject: bot, grantedBy };
    if (this.connectors.connection(connectionId)) this.connectors.grant({ ...to, ...(tools ? { tools } : {}) });
    else this.services.grantComputerServiceConnection(to);
    return null;
  }

  /** Whether one bot could be given all of `list`, before there is one. */
  givable(list: Pick<GiveConnection, "connectionId" | "owners" | "tools">[]): NotGivable | null {
    for (const [i, give] of list.entries()) {
      const { connectionId } = give;
      const refused = this.refusal(give);
      if (refused) return { connectionId, refused };
      const account = this.accountOf(connectionId);
      if (account !== null && list.slice(i + 1).some((later) => this.accountOf(later.connectionId) === account)) return { connectionId, refused: "same_account" };
    }
    return null;
  }

  private accountOf(connectionId: string): string | null {
    return this.connectors.connection(connectionId) ? null : this.services.accountOf(connectionId);
  }

  private refusal({ connectionId, owners, tools }: Pick<GiveConnection, "connectionId" | "owners" | "tools">): GiveRefusal | null {
    const connection = this.connectors.connection(connectionId);
    if (connection) {
      if (!owners.includes(connection.ownerUserId)) return "not_found";
      const out = this.connectors.wouldGrant({ connectionId, scope: "bot", subject: "", ...(tools ? { tools } : {}) });
      return "refused" in out ? out.refused : null;
    }
    if (!owners.some((owner) => this.services.getConnectionForUser(connectionId, owner))) return "not_found";
    if (tools) return "no_tools";
    return this.services.accountOf(connectionId) === null ? "not_connected" : null;
  }

  take(bot: string, connectionId: string): void {
    this.connectors.revoke(connectionId, "bot", bot);
    this.services.revokeComputerServiceConnection({ connectionId, scope: "bot", subject: bot });
  }
}
