// `page.set { sid, items: { id, visible? }[] }` (design 026 4.3): arranges a thread's page. It writes only
// what differs from how the page is, so asking for what is already so is no change and no op.

import type { Principal } from "../../../auth/principal.js";
import { isPerson } from "../audience.js";
import { arrangementOf, madeOnPage } from "../page.js";
import { readSession } from "../records.js";
import { isOwnSession, writesSession } from "../who-may.js";
import { byFor, isSid, isStr } from "./args.js";
import { Changes } from "./changes.js";
import { applied, refuse, type MutationFn } from "./outcome.js";
import { PAGE_ITEMS_MAX, type MutationName, type PageItem } from "./table.js";

const isItem = (v: unknown): v is PageItem => {
  if (typeof v !== "object" || v === null) return false;
  const { id, visible, ...more } = v as Record<string, unknown>;
  // A property this Org does not know is refused, not dropped: the caller would believe it was set.
  return isStr(id, 100) && (visible === undefined || typeof visible === "boolean") && Object.keys(more).length === 0;
};

const pageSet: MutationFn = (tx, p: Principal, args) => {
  const { sid, items } = args;
  if (!isSid(sid)) return refuse("invalid_request", "sid");
  if (!Array.isArray(items) || items.length === 0 || items.length > PAGE_ITEMS_MAX || !items.every(isItem)) return refuse("invalid_request", "items");
  const s = readSession(tx.sql, sid);
  if (!s || !(isOwnSession(p, sid) || writesSession(tx.sql, p, s))) return refuse("not_found");

  // The last word on a thing named twice.
  const asked = new Map((items as PageItem[]).map((i) => [i.id, i]));
  const fixed = [...asked.keys()].filter((id) => /^(nd|cs)_/.test(id));
  if (fixed.length > 0) return refuse("refused", "always_visible", { items: fixed });
  const made = new Set(madeOnPage(tx.sql, p, s).map((m) => m.made.id));
  const unknown = [...asked.keys()].filter((id) => !made.has(id));
  if (unknown.length > 0) return refuse("not_found", "not_on_page", { items: unknown });

  const have = new Map(arrangementOf(tx.sql, sid).map((a) => [a.thing, a]));
  const change = [...asked.values()].filter((i) => i.visible !== undefined && i.visible !== ((have.get(i.id)?.visible ?? 1) === 1));
  if (p.kind === "agent") {
    const theirs = change.filter((i) => isPerson(have.get(i.id)?.set_by)).map((i) => i.id);
    if (theirs.length > 0) return refuse("refused", "user_set", { items: theirs });
  }
  if (change.length === 0) return applied();

  const by = byFor(p, args);
  const ch = new Changes(tx, by);
  for (const i of change) {
    const id = `${sid}:${i.id}`;
    // The default as a row, so that the op has a before to go back to.
    if (!have.has(i.id)) tx.sql.exec("INSERT INTO arrangement (id, session_id, thing, visible, set_by, version, audience) VALUES (?, ?, ?, 1, NULL, ?, ?)", id, sid, i.id, tx.version(), s.audience);
    ch.set("arrangement", id, { visible: i.visible ? 1 : 0, set_by: by });
  }
  return applied({ op: ch.op({ name: "page.set", args: { sid, items: change }, sessionId: sid, audience: s.audience }) });
};

export const PAGE_MUTATIONS = { "page.set": pageSet } satisfies Partial<Record<MutationName, MutationFn>>;
