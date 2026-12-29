// The repositories a published bot may read (design 031 3.2): its rows, kept beside the GitHub installations they
// narrow. A row names a repository by GitHub's id, so a rename neither loses it nor gives the bot whichever repository
// takes the old name. Read is the only level there is, so a row has none.

import type { BotRepository } from "../contract.js";

export class BotRepositories {
  constructor(private readonly sql: SqlStorage) {
    // `full_name`: as last seen, for a list and for a name asked for after a rename. Never what a token is minted by.
    sql.exec(`CREATE TABLE IF NOT EXISTS bot_repositories (
      bot TEXT NOT NULL,
      repo_id INTEGER NOT NULL,
      full_name TEXT NOT NULL,
      at INTEGER NOT NULL,
      PRIMARY KEY (bot, repo_id)
    )`);
  }

  of(bot: string): BotRepository[] {
    return [...this.sql.exec<{ id: number; fullName: string }>("SELECT repo_id AS id, full_name AS fullName FROM bot_repositories WHERE bot = ? ORDER BY full_name, repo_id", bot)];
  }

  /** The same with when each was added, for the list its owner reads (bot-grants.ts). */
  rows(bot: string): (BotRepository & { at: number })[] {
    return [...this.sql.exec<{ id: number; fullName: string; at: number }>("SELECT repo_id AS id, full_name AS fullName, at FROM bot_repositories WHERE bot = ? ORDER BY rowid", bot)];
  }

  put(bot: string, { id, fullName }: BotRepository): void {
    this.sql.exec(
      "INSERT INTO bot_repositories (bot, repo_id, full_name, at) VALUES (?, ?, ?, ?) ON CONFLICT (bot, repo_id) DO UPDATE SET full_name = excluded.full_name",
      bot, id, fullName, Date.now(),
    );
  }

  /** One repository, or without `id` all the bot has. */
  remove(bot: string, id?: number): void {
    if (id === undefined) this.sql.exec("DELETE FROM bot_repositories WHERE bot = ?", bot);
    else this.sql.exec("DELETE FROM bot_repositories WHERE bot = ? AND repo_id = ?", bot, id);
  }

  /** The names GitHub just gave for these ids. */
  seen(repositories: readonly BotRepository[]): void {
    for (const { id, fullName } of repositories) this.sql.exec("UPDATE bot_repositories SET full_name = ? WHERE repo_id = ? AND full_name <> ?", fullName, id, fullName);
  }
}
