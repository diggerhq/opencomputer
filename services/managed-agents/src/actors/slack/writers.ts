// Which thread writer (design 029, S6) is a session's: an ordinary row, written once. The first writer claimed for the
// session that holds a thread is that session's for good. The row outlives the session, so that a claim which arrives
// after the deletion gets nothing, and so that no other session is ever given the same writer.

import { owed } from "../../durable/outbox.js";
import { type Sql } from "../../durable/sql.js";
import { conversationId } from "../org/conversations.js";
import { threads } from "./tables.js";

/** The owed group of the one call that erases a deleted session's writer. */
export const eraseGroup = (session: string): string => `erase:${session}`;

export const writers = {
  /**
   * The writer of `session`, which is `candidate` when it had none. Null, with nothing stored, when it is deleted or
   * another session has the thread: for good, as neither is ever undone. Throws while nobody has the thread, which the
   * session may yet get, and for a candidate that was once another session's. In a transaction.
   *
   * For a published bot's place the session is told from the bot and the key (org/conversations.ts), and nothing of the
   * main app's is read: two bots in one thread, and the main app beside them, are three sessions, each with its writer.
   */
  claim(tx: Sql, key: string, session: string, candidate: string, bot?: string): string | null {
    if (tx.exec("SELECT 1 FROM writer WHERE session_id = ? AND gone = 1", session).length) return null;
    const holder = bot === undefined ? threads.sessionOf(tx, key) : conversationId(bot, key);
    if (holder === undefined) throw new Error("no session has the thread yet");
    if (holder !== session) return null;
    tx.exec("INSERT INTO writer (session_id, id, bot) VALUES (?, ?, ?) ON CONFLICT DO NOTHING", session, candidate, bot ?? null);
    const id = this.idOf(tx, session);
    if (!id) throw new Error("the writer offered was another session's");
    return id;
  },
  /**
   * The session is deleted: no claim gives it a writer from here on, whether or not it had one. Its writer is owed
   * `erase` in the same transaction, tried until it answers. Said again, it is owed again, which changes nothing.
   */
  gone(tx: Sql, session: string): void {
    const { id } = tx.exec<{ id: string | null }>("INSERT INTO writer (session_id, gone) VALUES (?, 1) ON CONFLICT(session_id) DO UPDATE SET gone = 1 RETURNING id", session)[0]!;
    if (id) owed.add(tx, { group: eraseGroup(session), key: eraseGroup(session), call: "eraseWriter", body: { id }, schedule: { every: 60_000 } });
  },
  /**
   * The bot's app is out of Slack here: its writers are owed the word that its token is not to be used again, in the
   * transaction that drops the token. One owed call a bot, however many places it writes in.
   */
  detached(tx: Sql, bot: string): void {
    if (this.ofBot(tx, bot, "", 1).length) owed.add(tx, { group: `detach:${bot}`, key: `detach:${bot}`, call: "detachWriters", body: { bot }, schedule: { every: 60_000 } });
  },
  /** A bot's writers, by session, after one: a page. */
  ofBot(sql: Sql, bot: string, after: string, limit: number): { session: string; id: string }[] {
    return sql.exec<{ session: string; id: string }>("SELECT session_id AS session, id FROM writer WHERE bot = ? AND session_id > ? AND gone = 0 AND id IS NOT NULL ORDER BY session_id LIMIT ?", bot, after, limit);
  },
  /** The writer of a session that is not deleted. */
  idOf(sql: Sql, session: string): string | undefined {
    return sql.exec<{ id: string }>("SELECT id FROM writer WHERE session_id = ? AND gone = 0 AND id IS NOT NULL", session)[0]?.id;
  },
};
