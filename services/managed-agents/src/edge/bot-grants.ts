// The connections a published bot was given (design 031 3.1), one list over the two tables an Account keeps them in: a
// built-in service's (`computer_service_attachments`) and a connector's (./connectors/store.ts).
//
// Invariants:
// - only a connection of the bot's owner is given (`owners`: every id they hold connections under). Who may ask for it
//   is the Org's to decide, before it calls;
// - what may be given is asked in one place (`refusal`), for a check that writes nothing and for the write itself;
// - an id is a connector's where the connector store has it, and a built-in service's otherwise.

import { plainName } from "../../../../computer/contracts/plain-name.js";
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

export type GiveRefusal = "not_found" | "not_connected" | "no_approved_tools" | "tool_not_approved" | "no_tools" | "limit_reached" | "name_not_allowed";

export interface GiveConnection {
  connectionId: string;
  owners: string[];
  bot: string;
  /** The member who gives it. */
  grantedBy: string;
  tools?: ToolPin[];
}

/** A connector a bot's agent named. `own`: the connections to it that the bot's owner could give, each with all they approved. */
export interface ConnectorToAsk {
  name: string;
  /** Whether the bot can use one already. */
  given: boolean;
  own: { id: string; name: string; label: string; displayName?: string; tools: ToolPin[] }[];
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

  /** What each of `bots` was given. */
  of(bots: string[]): Record<string, BotConnection[]> {
    const out: Record<string, BotConnection[]> = Object.fromEntries(bots.map((bot) => [bot, []]));
    const given = (g: { scope: string; subject: string }) => g.scope === "bot" && g.subject in out;
    const named = (name: string, account: string) => ({ name, label: `${name} as ${account}` });
    for (const a of this.services.listComputerServiceAttachments().filter(given)) {
      out[a.subject]!.push({
        id: a.connectionId,
        ...named(serviceName(a.service), a.connection.displayName ?? a.connection.label),
        available: a.connection.status === "connected",
        addedAt: a.createdAt,
      });
    }
    // One that is disconnected has none: disconnecting forgets its grants.
    for (const g of this.connectors.grants().filter(given)) {
      const connection = this.connectors.connection(g.connectionId)!;
      out[g.subject]!.push({
        id: g.connectionId,
        ...named(this.connectors.connector(connection.connectorId)!.name, connection.account?.name ?? connection.label),
        tools: g.tools ?? [],
        available: true,
        addedAt: g.createdAt,
      });
    }
    return out;
  }

  /** Two of one name count as one: the owner's connection says which. Null when none is called that. */
  connectorToAsk({ wanted, owners, bot }: { wanted: string; owners: string[]; bot: string }): ConnectorToAsk | null {
    const nameOf = (c: { name: string }) => plainName(c.name) || "connector";
    const called = this.connectors.connectorsCalled(wanted);
    if (!called.length) return null;
    const given = this.connectors.grants().some((g) => g.scope === "bot" && g.subject === bot && called.some((c) => c.id === this.connectors.connection(g.connectionId)!.connectorId));
    const own = called.flatMap((c) => owners.flatMap((owner) => this.connectors.grantable(c.id, owner).map((g) => ({ ...g, name: nameOf(c) }))));
    return {
      name: nameOf(called[0]!),
      given,
      own: own.map((c) => ({ ...c, tools: this.connectors.inventory(c.id)!.tools.filter((t) => t.state === "approved").map(({ name, digest }) => ({ name, digest })) })),
    };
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
