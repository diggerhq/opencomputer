// What the host is told of a published bot beside its sessions (design 031 3.2): its name, by which its commits are
// signed, and which list of repositories a frame brings.
//
// Invariant: the host follows no list older than one it has seen, and refuses two under one revision (`PublishedBot9`,
// computer/contracts/host/frames.ts). A list is made of the bot's rows and of what GitHub last said of them, so it is
// compared as the frame would say it, whatever moved it, and its revision is written in the same step the frame is made.
// The row outlives the bot's repositories: a bot given some again goes on from the revision it had. A revision is the
// time it was made, so a Computer that has lost its rows still goes on from what a host has seen.

import type { PublishedBot } from "../../../host-protocol/workspace.js";

export class PublishedBots {
  constructor(private readonly sql: SqlStorage) {
    sql.exec("CREATE TABLE IF NOT EXISTS published_bots (bot TEXT PRIMARY KEY, name TEXT, revision INTEGER NOT NULL DEFAULT 0, repos TEXT)");
  }

  /** The name it has now: Org's word, with each session it starts. */
  named(bot: string, name: string | null): void {
    this.sql.exec("INSERT INTO published_bots (bot, name) VALUES (?, ?) ON CONFLICT (bot) DO UPDATE SET name = excluded.name", bot, name);
  }

  nameOf(bot: string): string | null {
    return this.row(bot)?.name ?? null;
  }

  /** The bot as a frame says it, having `repos` now. */
  having(bot: string, repos: PublishedBot["repos"]): PublishedBot {
    const said = JSON.stringify(repos);
    const row = this.row(bot);
    if (row?.repos === said) return { id: bot, revision: row.revision, repos };
    const revision = Math.max(Date.now(), (row?.revision ?? 0) + 1);
    this.sql.exec(
      "INSERT INTO published_bots (bot, revision, repos) VALUES (?, ?, ?) ON CONFLICT (bot) DO UPDATE SET revision = excluded.revision, repos = excluded.repos",
      bot, revision, said,
    );
    return { id: bot, revision, repos };
  }

  private row(bot: string) {
    return [...this.sql.exec<{ name: string | null; revision: number; repos: string | null }>("SELECT name, revision, repos FROM published_bots WHERE bot = ?", bot)][0];
  }
}
