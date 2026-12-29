// The GitHub tokens published bots were given (design 031 3.2), kept so that one can be taken back.
//
// Invariants:
// - a token here covers only repositories its bot has now, with no more rights than it has to each: what takes a
//   repository away, or lowers it to reading, takes its tokens out of here in the same step (`takeBack`), and none is
//   put here after that (`keep` looks again);
// - one taken out is revoked at GitHub. When GitHub does not say it is, it may work until it expires, within an hour, and
//   the owner is told so (`takeBack` says whether all ended);
// - the host is told a token expires so soon that it keeps none (computer/src/host/tokens.ts), so what a bot may do
//   next is decided here, each time;
// - they are stored sealed, and never logged.

import type { GitHubTokenMint } from "../../../protocol.js";
import type { RepositoryRights } from "../contract.js";
import type { BotRepositories } from "./bot-repositories.js";

/**
 * `write`: push, and open, approve and merge pull requests. `contents` is also branches and their deletion, tags,
 * releases and `repository_dispatch`. Never `workflows`, so it changes no workflow file; but what it pushes, and an
 * event it sends, runs the ones that are there.
 */
const BOT_PERMISSIONS: Record<RepositoryRights, Record<string, "read" | "write">> = {
  read: { contents: "read", metadata: "read" },
  write: { contents: "write", pull_requests: "write", metadata: "read" },
};

/** Throws for rights it does not know: a mint that names no permission is given all the installation has. */
export function botPermissions(rights: RepositoryRights): Record<string, "read" | "write"> {
  if (!Object.hasOwn(BOT_PERMISSIONS, rights)) throw new Error("This bot's rights to the repository are not known.");
  return { ...BOT_PERMISSIONS[rights] };
}

type Minted = Extract<GitHubTokenMint, { outcome: "minted" }>;

/** One token as asked for. `asker`: the session it is for, or "" for the bot's clones, which are nobody's. */
export interface BotTokenFor {
  bot: string;
  asker: string;
  rights: RepositoryRights;
  repositoryIds: number[];
}

export interface BotTokenDeps {
  sql: SqlStorage;
  repositories: BotRepositories;
  seal(token: string, context: string): Promise<string>;
  unseal(sealed: string, context: string): Promise<string>;
  /** False when GitHub did not say it is revoked. */
  revoke(token: string): Promise<boolean>;
}

/** One with less left is not given again: what it is for may take a while. */
const LEFT_MS = 10 * 60_000;
/** What the host is told is left of each: it keeps one until 5 minutes before that. */
const HOST_KEEPS_UNTIL_MS = 5 * 60_000;

type Row = { id: number; bot: string; sealed: string };

export class BotTokens {
  constructor(private readonly deps: BotTokenDeps) {
    deps.sql.exec(`CREATE TABLE IF NOT EXISTS bot_tokens (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      bot TEXT NOT NULL,
      asker TEXT NOT NULL,
      rights TEXT NOT NULL,
      repo_ids TEXT NOT NULL,
      sealed TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    )`);
  }

  async kept({ bot, asker, rights, repositoryIds }: BotTokenFor): Promise<string | null> {
    this.deps.sql.exec("DELETE FROM bot_tokens WHERE expires_at <= ?", Date.now());
    const [row] = [...this.deps.sql.exec<Row>(
      "SELECT id, bot, sealed FROM bot_tokens WHERE bot = ? AND asker = ? AND rights = ? AND repo_ids = ? AND expires_at > ? ORDER BY expires_at DESC LIMIT 1",
      bot, asker, rights, JSON.stringify(repositoryIds), Date.now() + LEFT_MS,
    )];
    return row ? this.open(row) : null;
  }

  /** Whether the bot may still have it: what it can use may have changed while GitHub was asked. One it may not is revoked. */
  async keep({ bot, asker, rights, repositoryIds }: BotTokenFor, { token, expiresAt }: Minted): Promise<boolean> {
    const sealed = await this.deps.seal(token, bot);
    const has = new Map(this.deps.repositories.of(bot).map((r) => [r.id, r.rights]));
    if (!repositoryIds.every((id) => has.has(id) && (rights === "read" || has.get(id) === "write"))) {
      await this.revoke(bot, token);
      return false;
    }
    this.deps.sql.exec("INSERT INTO bot_tokens (bot, asker, rights, repo_ids, sealed, expires_at) VALUES (?, ?, ?, ?, ?, ?)", bot, asker, rights, JSON.stringify(repositoryIds), sealed, Date.parse(expiresAt));
    return true;
  }

  /**
   * The bot has this repository no more, or (`writes`) only to read. Call it in the step that changed the row.
   * False when one of them may still work.
   */
  async takeBack(bot: string, id: number | undefined, only?: "writes"): Promise<boolean> {
    const rows = [...this.deps.sql.exec<Row & { expires_at: number }>(
      `DELETE FROM bot_tokens WHERE bot = ? ${id === undefined ? "" : "AND EXISTS (SELECT 1 FROM json_each(repo_ids) WHERE value = ?)"} ${only ? "AND rights = 'write'" : ""} RETURNING id, bot, sealed, expires_at`,
      ...[bot, ...(id === undefined ? [] : [id])],
    )];
    const ended = await Promise.all(rows.filter((row) => row.expires_at > Date.now()).map(async (row) => {
      const token = await this.open(row);
      return token === null ? this.notRevoked(bot, "sealed") : this.revoke(bot, token);
    }));
    return ended.every(Boolean);
  }

  /** As the host is told it. */
  static forHost(token: string): { token: string; expiresAt: string } {
    return { token, expiresAt: new Date(Date.now() + HOST_KEEPS_UNTIL_MS).toISOString() };
  }

  /** Null for one that does not open: the key it was sealed with is gone. */
  private async open(row: Row): Promise<string | null> {
    return this.deps.unseal(row.sealed, row.bot).catch(() => null);
  }

  private async revoke(bot: string, token: string): Promise<boolean> {
    return (await this.deps.revoke(token)) || this.notRevoked(bot, "github");
  }

  /** `sealed`: it could not be opened, so GitHub was not asked. */
  private notRevoked(bot: string, reason: "sealed" | "github"): false {
    console.warn(JSON.stringify({ level: "warn", event: "bot.token_not_revoked", bot, reason }));
    return false;
  }
}
