// A thread's page (design 026 4.3): its own things and those of the open threads under it, and the
// arrangement, which is how the page differs from that default.
//
// Invariants: the arrangement belongs to the page and never changes a thing, so a thread and the one
// above it may show the same result differently; no row means the default, visible; a need and a
// thread are always visible (design 026, guarantee 4). `page.set` (mutations/page.ts) writes it.

import type { Principal } from "../../auth/principal.js";
import type { Sql } from "../../durable/sql.js";
import type { Page, PageRow } from "./contract.js";
import { isoOrNull } from "./iso.js";
import { shownNeeds } from "./needs.js";
import { childrenOf, descendantsOf, readSession, type Raw, type SessionRec } from "./records.js";
import type { Tx } from "./tx.js";
import { seesSession } from "./who-may.js";
import { nameOf, stateOf } from "./work.js";

export interface ArrangementRec extends Raw {
  id: string;
  session_id: string;
  thing: string;
  visible: number;
  set_by: string | null;
}

export const arrangementOf = (sql: Sql, sid: string): ArrangementRec[] => sql.exec<ArrangementRec>("SELECT * FROM arrangement WHERE session_id = ? ORDER BY id", sid);

/** A thing is no more: so is its place on every page. */
export function forgetThing(tx: Tx, thing: string): void {
  for (const r of tx.sql.exec<{ id: string }>("SELECT id FROM arrangement WHERE thing = ?", thing)) tx.remove("arrangement", r.id);
}

/** The threads whose things are on `s`'s page, itself first: those under it that are not Done and that `p` sees. */
export const threadsOnPage = (sql: Sql, p: Principal, s: SessionRec): SessionRec[] => [s, ...descendantsOf(sql, s.id).filter((d) => d.done_at === null && seesSession(sql, p, d))];

type Made = { id: string; session_id: string; kind: string; title: string | null; ref: string; state: string | null; created_at: number | null };

/** The results on `s`'s page: a device has its own panel and is not among them. */
export const madeOnPage = (sql: Sql, p: Principal, s: SessionRec): { made: Made; from: SessionRec }[] =>
  threadsOnPage(sql, p, s).flatMap((from) =>
    sql.exec<Made>("SELECT id, session_id, kind, title, ref, state, created_at FROM result WHERE session_id = ? AND kind != 'device' ORDER BY created_at, id", from.id).map((made) => ({ made, from })),
  );

/** `s`'s page as the person sees it; null when `p` may not see the thread. */
export function pageOf(sql: Sql, p: Principal, sid: string): Page | null {
  const s = readSession(sql, sid);
  if (!s || !seesSession(sql, p, s)) return null;
  const arranged = new Map(arrangementOf(sql, sid).map((a) => [a.thing, a]));
  const via = (from: SessionRec): PageRow["thread"] => (from.id === sid ? null : { id: from.id, title: nameOf(from) });
  const doc = sql.exec("SELECT 1 FROM doc WHERE session_id = ?", sid).length > 0;
  const shown = { visible: true, setBy: null };
  return {
    id: sid,
    title: nameOf(s),
    sections: [
      {
        name: "needs",
        rows: threadsOnPage(sql, p, s).flatMap((from) =>
          shownNeeds(sql, from.id).map((n) => ({ id: n.id, kind: "need", title: n.what, state: n.state, createdAt: isoOrNull(n.created_at), thread: via(from), ...shown })),
        ),
      },
      {
        name: "threads",
        rows: childrenOf(sql, sid)
          .filter((c) => seesSession(sql, p, c))
          .map((c) => ({ id: c.id, kind: "thread", title: nameOf(c), state: stateOf(sql, c), createdAt: isoOrNull(c.created_at), thread: null, ...shown })),
      },
      {
        name: "made",
        rows: [
          ...(doc ? [{ id: sid, kind: "doc", title: "Doc", state: null, createdAt: null, thread: null, ...shown }] : []),
          ...madeOnPage(sql, p, s).map(({ made, from }) => {
            const a = arranged.get(made.id);
            return { id: made.id, kind: made.kind, title: made.title ?? made.ref, state: made.state, createdAt: isoOrNull(made.created_at), thread: via(from), visible: a ? a.visible === 1 : true, setBy: a?.set_by ?? null };
          }),
        ],
      },
    ],
  };
}
