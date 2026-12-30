// What a published bot can use, as one list (design 031 3.1). Each entry stays in the store that serves it: a connection
// in the Account, a repository (bot-repositories.ts) and a secret (secrets/secrets-store.ts) here. Nothing is kept of the
// list itself, and nothing that leaves this file has a secret's value.
//
// Who may read or change it is the Org's to decide (actors/org/bot-grants.ts), which is this file's only caller and
// sends one change to a bot at a time: what a change did is told by the list before it and after it.

import { isDeepStrictEqual } from "node:util";
import type { BotConnection, GiveConnection, GiveRefusal, NotGivable } from "../../../edge/bot-grants.js";
import type { BotGrant, BotGrantChange, ComputerRpc, EntryRefused, GrantsAfter, PutBotGrant, RepositoryRights, TokenOut } from "../contract.js";
import type { SecretActor, SecretsStore } from "./secrets/secrets-store.js";

interface Repository {
  id: number;
  fullName: string;
}

export interface BotGrantDeps {
  account(): {
    connectionsOfBots(bots: string[]): Promise<Record<string, BotConnection[]>>;
    giveConnectionToBot(give: GiveConnection): Promise<GiveRefusal | null>;
    givableToBot(list: Pick<GiveConnection, "connectionId" | "owners" | "tools">[]): Promise<NotGivable | null>;
    takeConnectionFromBot(bot: string, connectionId: string): Promise<void>;
  };
  /** Every id a member holds connections under. */
  ownersOf(member: string): string[];
  /** The bot's repositories, and when each was added. */
  rows(bot: string): (Repository & { rights: RepositoryRights; at: number })[];
  /** What the organization's installations grant, asked of GitHub now, as `put` asks. */
  reached(): Promise<{ id?: number }[]>;
  put(bot: string, id: number, rights: RepositoryRights): Promise<(Repository & TokenOut) | null>;
  remove(bot: string, id: number): Promise<TokenOut>;
  /** What GitHub lets the bot reach: as last listed, and listed again (undefined: it was a moment ago). */
  listed(bot: string): { id?: number; fullName: string }[];
  relist(bot: string): Promise<{ id?: number; fullName: string }[] | undefined>;
  secrets: Pick<SecretsStore, "botRows" | "putForBot" | "removeForBot">;
  /** Its running sessions get the bot's secrets as they are now. */
  pushSecrets(bot: string): Promise<void>;
}

const REPOSITORY_ID = /^[1-9][0-9]{0,15}$/;

const by = (owner: string | undefined, via: PutBotGrant["via"]): SecretActor => ({ id: owner ?? "system", surface: via ?? "system" });

export class BotGrants {
  constructor(private readonly deps: BotGrantDeps) {}

  async of(bot: string): Promise<BotGrant[]> {
    return (await this.ofEach([bot]))[bot]!;
  }

  /** The list of each of `bots`, by id: the Account is asked once for them all, and GitHub only where a list lacks a repository. */
  async ofEach(bots: string[]): Promise<Record<string, BotGrant[]>> {
    const connections = await this.deps.account().connectionsOfBots(bots);
    const repositories = await this.repositories(bots);
    return Object.fromEntries(bots.map((bot) => [bot, this.list(bot, connections[bot] ?? [], repositories(bot))]));
  }

  private list(bot: string, connections: BotConnection[], repositories: BotGrant[]): BotGrant[] {
    return [
      ...connections.map((c): BotGrant => ({ kind: "connection", rights: "use", ...c })),
      ...repositories,
      ...this.deps.secrets.botRows(bot).map(({ name, file, at }): BotGrant => ({ kind: "secret", id: name, name, label: name, rights: "use", ...(file ? { file } : {}), available: true, addedAt: new Date(at).toISOString() })),
    ].sort((a, b) => (a.addedAt < b.addedAt ? -1 : a.addedAt > b.addedAt ? 1 : a.id < b.id ? -1 : 1));
  }

  /** The first of `grants` that a bot of `owner`'s would not be given, asked before there is a bot. Writes nothing. */
  async givable({ owner, grants }: { owner: string; grants: Pick<PutBotGrant, "kind" | "id" | "tools">[] }): Promise<EntryRefused | null> {
    const connections = grants.filter((g) => g.kind === "connection");
    const refused = connections.length === 0 ? null : await this.deps.account().givableToBot(connections.map(({ id, tools }) => ({ connectionId: id, owners: this.deps.ownersOf(owner), ...(tools ? { tools } : {}) })));
    if (refused) return { kind: "connection", id: refused.connectionId, refused: refused.refused };
    const repositories = grants.filter((g) => g.kind === "repository");
    if (repositories.length === 0) return null;
    const reached = new Set((await this.deps.reached()).map((r) => String(r.id)));
    const none = repositories.find((g) => !REPOSITORY_ID.test(g.id) || !reached.has(g.id));
    return none ? { kind: "repository", id: none.id, refused: "not_found" } : null;
  }

  async put({ bot, owner, kind, id, tools, rights = "read", secret, via, asked }: PutBotGrant): Promise<GrantsAfter | { refused: GiveRefusal }> {
    const before = await this.of(bot);
    if (kind === "connection") {
      const refused = await this.deps.account().giveConnectionToBot({ connectionId: id, owners: this.deps.ownersOf(owner), bot, grantedBy: owner, ...(tools ? { tools } : {}) });
      if (refused) return { refused };
    } else if (kind === "secret") {
      if (!secret) return { refused: "not_found" };
      const done = await this.deps.secrets.putForBot(bot, { name: id, ...secret }, by(owner, via));
      if (done === "full") return { refused: "limit_reached" };
      if (done === "name") return { refused: "name_not_allowed" };
      await this.deps.pushSecrets(bot);
      // Another value is a change, and the list does not show one.
      return this.after(bot, before, done === "replaced" ? id : undefined);
    } else {
      const writes = asked === true && before.some((g) => g.kind === "repository" && g.id === id && g.rights === "write");
      const put = REPOSITORY_ID.test(id) ? await this.deps.put(bot, Number(id), writes ? "write" : rights) : null;
      if (!put) return { refused: "not_found" };
      if (put.tokenOut) return { ...(await this.after(bot, before)), tokenOut: true };
    }
    return this.after(bot, before);
  }

  async remove({ bot, kind, id, owner, via }: Parameters<ComputerRpc["removeBotGrant"]>[0]): Promise<GrantsAfter> {
    const before = await this.of(bot);
    let out: TokenOut = {};
    if (kind === "connection") await this.deps.account().takeConnectionFromBot(bot, id);
    else if (kind === "secret") {
      if (this.deps.secrets.removeForBot(bot, id, by(owner, via))) await this.deps.pushSecrets(bot);
    } else if (REPOSITORY_ID.test(id)) out = await this.deps.remove(bot, Number(id));
    return { ...(await this.after(bot, before)), ...out };
  }

  /** The repository a bot's agent named, for it to ask its owner for (design 031 5). `given`: it has these rights to it already. */
  async repositoryToAsk(bot: string, fullName: string, rights: RepositoryRights): Promise<{ id: string; label: string } | "given" | "none"> {
    const named = (r: { id?: number; fullName: string }) => r.id !== undefined && r.fullName.toLowerCase() === fullName.toLowerCase();
    // Asked for now: a name in the last list may be another repository's by today.
    const found = ((await this.deps.relist(bot)) ?? this.deps.listed(bot)).find(named);
    if (!found) return "none";
    return this.deps.rows(bot).some((r) => r.id === found.id && (rights === "read" || r.rights === "write")) ? "given" : { id: String(found.id), label: found.fullName };
  }

  private async after(bot: string, before: BotGrant[], replaced?: string): Promise<GrantsAfter> {
    const grants = await this.of(bot);
    const entry = ({ kind, id, label }: BotGrant) => ({ kind, id, label });
    const at = (list: BotGrant[], g: BotGrant) => list.find((o) => o.kind === g.kind && o.id === g.id);
    const changes: BotGrantChange[] = [
      ...before.filter((g) => !at(grants, g)).map((g) => ({ change: "removed" as const, ...entry(g) })),
      ...grants.flatMap((g): BotGrantChange[] => {
        const was = at(before, g);
        if (!was) return [{ change: "added", ...entry(g) }];
        const other = g.kind === "secret" && g.id === replaced;
        return !other && was.rights === g.rights && isDeepStrictEqual(was.tools, g.tools) ? [] : [{ change: "changed", ...entry(g) }];
      }),
    ];
    return { grants, changes };
  }

  /**
   * The repositories of any of `bots`, each from what GitHub lets that bot reach. Listed again only for a bot whose list
   * lacks one of its own: those that share the organization's list are one listing, by `relist`'s stamp.
   */
  private async repositories(bots: string[]): Promise<(bot: string) => BotGrant[]> {
    const lacks = (bot: string) => {
      const ids = new Set(this.deps.listed(bot).map((r) => r.id));
      return this.deps.rows(bot).some((r) => !ids.has(r.id));
    };
    // One the last list lacks may have come back since. GitHub not answering is no reason to have no list.
    await Promise.all(bots.filter(lacks).map((bot) => this.deps.relist(bot).catch(() => undefined)));
    return (bot) => {
      const listed = new Map(this.deps.listed(bot).map((r) => [r.id, r.fullName]));
      return this.deps.rows(bot).map(({ id, fullName, rights, at }) => {
        const name = listed.get(id) ?? fullName;
        return { kind: "repository", id: String(id), name, label: name, rights, available: listed.has(id), addedAt: new Date(at).toISOString() };
      });
    };
  }
}
