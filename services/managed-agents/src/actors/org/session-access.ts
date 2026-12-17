// Changing who a session is for (spec 18.7, 36.2): `patchSession` and the `session.access` mutation.

import type { SessionAccess } from "../../api-objects/objects.js";
import { accessRows } from "./audience.js";
import type { SessionRec } from "./records.js";
import { FEED_KINDS, FEED_TIES, feedKey } from "./schema.js";
import type { Tx } from "./tx.js";

/** Change a session's access: its `writers`, and when the audience changes, its rows under the new one with `gone` to the old (spec 18.7). */
export function setAccess(tx: Tx, s: SessionRec, wanted: SessionAccess): void {
  const rows = accessRows(s.owner, { mode: wanted.mode, people: wanted.people.filter((m) => m !== s.owner) });
  tx.sql.exec("UPDATE session SET writers = ? WHERE id = ?", JSON.stringify(rows.writers), s.id);
  tx.stamp("session", s.id);
  if (rows.audience !== s.audience) {
    // Every table whose rows are tied to a session (`FEED_TIES`).
    for (const table of FEED_KINDS) {
      const column = FEED_TIES[table].session;
      if (column === undefined) continue;
      const moved = tx.sql.exec<{ id: string }>(`UPDATE ${table} SET audience = ?, version = ? WHERE ${column} = ? AND audience = ? RETURNING ${feedKey(table)} AS id`, rows.audience, tx.version(), s.id, s.audience);
      for (const row of moved) tx.gone(table, row.id, [s.audience]);
    }
    tx.sql.exec("UPDATE occurrence SET audience = ? WHERE session_id = ? AND audience = ?", rows.audience, s.id, s.audience);
  }
  tx.sendAccess(s.id);
}
