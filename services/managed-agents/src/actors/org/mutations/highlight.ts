// `highlight.set` (work 194): a passage of a thread that stays marked, for everyone who sees the thread.

import { readSession } from "../records.js";
import { writesSession } from "../who-may.js";
import { byFor, isSid, isStr } from "./args.js";
import { applied, refuse, type MutationFn } from "./outcome.js";
import { HIGHLIGHT_MAX, type MutationName } from "./table.js";

/**
 * `highlight.set { highlightId, sid, seq, passage, on }`: anyone who may write to the thread marks a passage, and
 * unmarks one, whoever marked it. A passage is found by where it is, not by the id sent: two people (or two tabs) may
 * each have named the same one. An unmarked one is deleted. No op: the same press again is its Undo.
 */
const highlightSet: MutationFn = (tx, p, args) => {
  const { highlightId, sid, seq, passage, on } = args;
  if (typeof highlightId !== "string" || !/^hl_[0-9A-Za-z]{4,40}$/.test(highlightId)) return refuse("invalid_request", "highlightId");
  if (!isSid(sid)) return refuse("invalid_request", "sid");
  if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 1) return refuse("invalid_request", "seq");
  if (!isStr(passage, HIGHLIGHT_MAX.passage) || passage.trim() === "") return refuse("invalid_request", "passage");
  if (typeof on !== "boolean") return refuse("invalid_request", "on");
  const s = readSession(tx.sql, sid);
  if (!s || !writesSession(tx.sql, p, s)) return refuse("not_found");
  const have = tx.sql.exec<{ id: string }>("SELECT id FROM highlight WHERE session_id = ? AND at_seq = ? AND passage = ?", sid, seq, passage)[0];
  if (!on) {
    if (have) tx.remove("highlight", have.id);
    return applied();
  }
  if (have) return applied();
  if (tx.sql.exec("SELECT 1 FROM highlight WHERE id = ?", highlightId).length > 0) return refuse("taken");
  if (tx.sql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM highlight WHERE session_id = ?", sid)[0]!.c >= HIGHLIGHT_MAX.count) return refuse("refused", "too_many_highlights");
  tx.sql.exec(
    "INSERT INTO highlight (id, session_id, at_seq, passage, by, created_at, version, audience) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    highlightId, sid, seq, passage, byFor(p, args), tx.now, tx.version(), s.audience,
  );
  return applied();
};

export const HIGHLIGHT_MUTATIONS = {
  "highlight.set": highlightSet,
} satisfies Partial<Record<MutationName, MutationFn>>;
