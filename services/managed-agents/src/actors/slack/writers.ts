// Which thread writer (design 029, S6) is a session's: an ordinary row, written once. The first writer claimed for the
// session that holds a thread is that session's for good. The row outlives the session, so that a claim which arrives
// after the deletion gets nothing, and so that no other session is ever given the same writer.

import { type Sql } from "../../durable/sql.js";
import { threads } from "./tables.js";

export const writers = {
  /**
   * The writer of `session`, which is `candidate` when it had none. Null, with nothing stored, when the session does not
   * hold the thread, when it is deleted, or when the candidate was once another session's. In a transaction.
   */
  claim(tx: Sql, key: string, session: string, candidate: string): string | null {
    if (threads.sessionOf(tx, key) !== session) return null;
    tx.exec("INSERT INTO writer (session_id, id) VALUES (?, ?) ON CONFLICT DO NOTHING", session, candidate);
    return this.idOf(tx, session) ?? null;
  },
  /** The writer of a session that is not deleted. */
  idOf(sql: Sql, session: string): string | undefined {
    return sql.exec<{ id: string }>("SELECT id FROM writer WHERE session_id = ? AND gone = 0 AND id IS NOT NULL", session)[0]?.id;
  },
};
