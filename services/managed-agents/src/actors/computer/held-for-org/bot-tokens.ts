// The GitHub tokens published bots were given (design 031 3.2), kept so that one can be taken back.
//
// Invariants:
// - a token here covers only repositories its bot has now, with no more rights than it has to each: what takes a
//   repository away, or lowers it to reading, marks its tokens `owed` in the same step (`takeBack`), and none is put here
//   after that (`keep` looks again);
// - an owed one is given to nobody, and is here until GitHub says it is revoked or it has expired, within an hour: it is
//   tried at once, then again and again (`retry`). The owner is told when the first try did not end all (`takeBack`);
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
  /** Which GitHub App it is of, and where: another App bound for the bot is another installation (design 034 section 7). */
  installationId: string;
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
  /** Has `retry` called for the bot, in this step's transaction, until it says none is left. */
  owe(bot: string): void;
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
    // A token kept from before `installation_id` was is used no more, and still taken back with the others.
    for (const column of ["owed INTEGER NOT NULL DEFAULT 0", "installation_id TEXT NOT NULL DEFAULT ''"]) {
      try {
        deps.sql.exec(`ALTER TABLE bot_tokens ADD COLUMN ${column}`);
      } catch {
        // Already there.
      }
    }
  }

  async kept({ bot, asker, installationId, rights, repositoryIds }: BotTokenFor): Promise<string | null> {
    this.dropExpired();
    const [row] = [...this.deps.sql.exec<Row>(
      "SELECT id, bot, sealed FROM bot_tokens WHERE bot = ? AND asker = ? AND installation_id = ? AND rights = ? AND repo_ids = ? AND owed = 0 AND expires_at > ? ORDER BY expires_at DESC LIMIT 1",
      bot, asker, installationId, rights, JSON.stringify(repositoryIds), Date.now() + LEFT_MS,
    )];
    return row ? this.open(row) : null;
  }

  /** Whether the bot may still have it: what it can use may have changed while GitHub was asked. One it may not is revoked. */
  async keep({ bot, asker, installationId, rights, repositoryIds }: BotTokenFor, { token, expiresAt }: Minted): Promise<boolean> {
    const sealed = await this.deps.seal(token, bot);
    const has = new Map(this.deps.repositories.of(bot).map((r) => [r.id, r.rights]));
    const may = repositoryIds.every((id) => has.has(id) && (rights === "read" || has.get(id) === "write"));
    const row = this.deps.sql.exec<Row>(
      "INSERT INTO bot_tokens (bot, asker, installation_id, rights, repo_ids, sealed, expires_at, owed) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id, bot, sealed",
      bot, asker, installationId, rights, JSON.stringify(repositoryIds), sealed, Date.parse(expiresAt), may ? 0 : 1,
    ).one();
    if (!may) {
      this.deps.owe(bot);
      await this.revoke([row]);
    }
    return may;
  }

  /**
   * The bot has this repository no more, or (`writes`) only to read. Call it in the step that changed the row.
   * False when one of them may still work.
   */
  async takeBack(bot: string, id: number | undefined, only?: "writes"): Promise<boolean> {
    this.dropExpired();
    return this.end(bot, [...this.deps.sql.exec<Row>(
      `UPDATE bot_tokens SET owed = 1 WHERE bot = ? AND owed = 0 ${id === undefined ? "" : "AND EXISTS (SELECT 1 FROM json_each(repo_ids) WHERE value = ?)"} ${only ? "AND rights = 'write'" : ""} RETURNING id, bot, sealed`,
      ...[bot, ...(id === undefined ? [] : [id])],
    )]);
  }

  private async end(bot: string, rows: Row[]): Promise<boolean> {
    if (rows.length === 0) return true;
    this.deps.owe(bot);
    return this.revoke(rows);
  }

  /**
   * The bot acts through these installations now: what it was handed of any other is taken back. What it has of these
   * stays, so a change it is told of late, or twice, ends nothing it is at work with. False as in `takeBack`.
   */
  async takeBackOthers(bot: string, installationIds: string[]): Promise<boolean> {
    this.dropExpired();
    return this.end(bot, [...this.deps.sql.exec<Row>(
      "UPDATE bot_tokens SET owed = 1 WHERE bot = ? AND owed = 0 AND installation_id NOT IN (SELECT value FROM json_each(?)) RETURNING id, bot, sealed",
      bot, JSON.stringify(installationIds),
    )]);
  }

  /** The bot's owed tokens once more. False while one may still work. */
  async retry(bot: string): Promise<boolean> {
    this.dropExpired();
    return this.revoke([...this.deps.sql.exec<Row>("SELECT id, bot, sealed FROM bot_tokens WHERE bot = ? AND owed = 1", bot)]);
  }

  /** As the host is told it. */
  static forHost(token: string): { token: string; expiresAt: string } {
    return { token, expiresAt: new Date(Date.now() + HOST_KEEPS_UNTIL_MS).toISOString() };
  }

  /** Null for one that does not open: the key it was sealed with is gone. */
  private async open(row: Row): Promise<string | null> {
    return this.deps.unseal(row.sealed, row.bot).catch(() => null);
  }

  private dropExpired(): void {
    this.deps.sql.exec("DELETE FROM bot_tokens WHERE expires_at <= ?", Date.now());
  }

  /** Asks GitHub to end each. One it ended goes from here, and so does one that does not open, which nobody can ask about. */
  private async revoke(rows: Row[]): Promise<boolean> {
    const ended = await Promise.all(rows.map(async (row) => {
      const token = await this.open(row);
      const revoked = token !== null && (await this.deps.revoke(token));
      if (revoked || token === null) this.deps.sql.exec("DELETE FROM bot_tokens WHERE id = ?", row.id);
      if (!revoked) console.warn(JSON.stringify({ level: "warn", event: "bot.token_not_revoked", bot: row.bot, reason: token === null ? "sealed" : "github" }));
      return revoked;
    }));
    return ended.every(Boolean);
  }
}
