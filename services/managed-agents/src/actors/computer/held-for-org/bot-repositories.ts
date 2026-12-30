// The repositories a published bot may read, or also write to (design 031 3.2): its rows, kept beside the GitHub
// installations they narrow. A row names a repository by GitHub's id, so a rename neither loses it nor gives the bot
// whichever repository takes the old name.

import type { BotRepository, RepositoryRights } from "../contract.js";
import { repositoryFolder } from "./github.js";

/** A row: `fullName` as the repository was given, and the name its clone goes by. */
export interface BotRepositoryRow extends BotRepository {
  rights: RepositoryRights;
  folder: string;
}

export class BotRepositories {
  constructor(private readonly sql: SqlStorage) {
    // `folder`: chosen once, when the repository is given, and kept. The host removes a clone whose name changes or
    // comes to stand for another repository, with the commits only it had.
    sql.exec(`CREATE TABLE IF NOT EXISTS bot_repositories (
      bot TEXT NOT NULL,
      repo_id INTEGER NOT NULL,
      full_name TEXT NOT NULL,
      at INTEGER NOT NULL,
      folder TEXT NOT NULL DEFAULT '',
      rights TEXT NOT NULL DEFAULT 'read',
      PRIMARY KEY (bot, repo_id)
    )`);
    const columns = [...sql.exec<{ name: string }>("PRAGMA table_info(bot_repositories)")].map((column) => column.name);
    if (!columns.includes("rights")) sql.exec("ALTER TABLE bot_repositories ADD COLUMN rights TEXT NOT NULL DEFAULT 'read'");
    if (columns.includes("folder")) return;
    sql.exec("ALTER TABLE bot_repositories ADD COLUMN folder TEXT NOT NULL DEFAULT ''");
    for (const { bot, id, fullName } of [...sql.exec<{ bot: string; id: number; fullName: string }>("SELECT bot, repo_id AS id, full_name AS fullName FROM bot_repositories ORDER BY rowid")]) {
      sql.exec("UPDATE bot_repositories SET folder = ? WHERE bot = ? AND repo_id = ?", this.freeFolder(bot, { id, fullName }), bot, id);
    }
  }

  /** In the order they were given. */
  of(bot: string): BotRepositoryRow[] {
    return [...this.sql.exec<{ id: number; fullName: string; folder: string; rights: RepositoryRights }>("SELECT repo_id AS id, full_name AS fullName, folder, rights FROM bot_repositories WHERE bot = ? ORDER BY rowid", bot)];
  }

  /** The same with when each was added, for the list its owner reads (bot-grants.ts). */
  rows(bot: string): (BotRepository & { rights: RepositoryRights; at: number })[] {
    return [...this.sql.exec<{ id: number; fullName: string; rights: RepositoryRights; at: number }>("SELECT repo_id AS id, full_name AS fullName, rights, at FROM bot_repositories WHERE bot = ? ORDER BY rowid", bot)];
  }

  /** With these rights from now on, also when the bot has it. */
  put(bot: string, repository: BotRepository, rights: RepositoryRights): void {
    this.sql.exec(
      "INSERT INTO bot_repositories (bot, repo_id, full_name, at, folder, rights) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (bot, repo_id) DO UPDATE SET rights = excluded.rights",
      bot, repository.id, repository.fullName, Date.now(), this.freeFolder(bot, repository), rights,
    );
  }

  /** One repository, or without `id` all the bot has. */
  remove(bot: string, id?: number): void {
    if (id === undefined) this.sql.exec("DELETE FROM bot_repositories WHERE bot = ?", bot);
    else this.sql.exec("DELETE FROM bot_repositories WHERE bot = ? AND repo_id = ?", bot, id);
  }

  private freeFolder(bot: string, repository: BotRepository): string {
    return repositoryFolder(repository, new Set(this.of(bot).map((row) => row.folder.toLowerCase())));
  }
}
