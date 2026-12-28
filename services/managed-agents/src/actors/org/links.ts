// Links between threads (work 194): one row for each link to a thread that a message or a summary holds, with where it was
// written, where it leads, who wrote it and the words around it, which say what the link means. Agents follow them both ways.
//
// Invariants: a row is never written by hand. It is read from what was written, and goes when that does, so nobody keeps
// links in order. A thread's log says only that something happened (feed.ts `linksOwed`); Org then reads the messages past
// its cursor, in an alarm, and threads from before links were kept are read the same way. A link to its own thread, or to one
// Org does not have, is not a link.
//
// Access: a link a person wrote lets the agent it was written to read the thread it leads to (`grants`), when that person
// reads it and nobody reads the answer who does not (actor.ts `mayReadSource`). A link an agent wrote lets nobody read anything:
// so what an agent words and a person only presses (a need's option, a suggested reply) may hold none (`hasLink`), and
// an agent's post into a Slack thread, which arrives as its owner's message, is the agent's.

import type { ApiEvent } from "../../api-objects/objects.js";
import { byOfActor, type Principal } from "../../auth/principal.js";
import { alarms } from "../../durable/alarms.js";
import type { Sql } from "../../durable/sql.js";
import { isMemberId, isSessionId } from "../../ids/session-ids.js";
import { isPostedFor } from "../../slack-api/posted-for.js";
import type { EventsPage, EventsQuery } from "../session-log/contract.js";
import { mayReadSource } from "./actor.js";
import { sharedWith } from "./audience.js";
import type { LinkRow, ThreadLinks } from "./contract.js";
import { iso } from "./iso.js";
import { LINK_EVENTS_MAX, LINK_READ_TRIES, LINK_RETRY_MS, LINK_SESSIONS_MAX, LINK_WORDS_MAX, LINKS_PER_TEXT_MAX, LINKS_SHOWN_MAX } from "./limits.js";
import { readSession, type SessionRec } from "./records.js";
import { transact, type Tx } from "./tx.js";
import { seesSession } from "./who-may.js";
import { nameOf } from "./work.js";

/** The alarm that reads the messages written since. */
export const LINKS_DUE = "links";

// ------------------------------------------------------------------ what a text links to

export interface Found {
  to: string;
  /** The message it leads to; null for the thread. */
  seq: number | null;
  /** The words of that message it names. */
  passage: string | null;
  /** The line it stands in, without the address. */
  words: string;
}

// The address of a thread in the app: `…/t/<thread>?at=<event>&q=<words>` (web/src/surface/store/passage.ts).
// What stands before `/t/` has a bound, so that a long run of slashes costs no more than its length.
const ADDRESS = /(?:(?:https?:\/)?\/[^\s<>()[\]"'`|]{0,200})?\/t\/(cs_[0-9a-z]+)(?:\?([^\s<>()[\]"'`|#]*))?(?:#[^\s<>()[\]"'`|]*)?/g;

/** The line as it reads: a Markdown or Slack link is its label, a bare address nothing. */
const readable = (line: string): string =>
  line
    .replace(/\[([^\]]*)\]\([^)\s]*\)/g, "$1")
    .replace(/<https?:[^|>\s]*\|([^>]*)>/g, "$1")
    .replace(ADDRESS, "")
    .replace(/<>|\(\)/g, "")
    .replace(/\s+/g, " ")
    .trim();

/** `line` around `at`, so that a paragraph on one line gives the words by the link. */
function near(line: string, at: number): string {
  if (line.length <= LINK_WORDS_MAX * 4) return line;
  const from = Math.max(0, at - LINK_WORDS_MAX * 2);
  // From a space on, so that no word or address is cut in two.
  const start = from === 0 ? 0 : line.indexOf(" ", from) + 1 || from;
  return line.slice(start > at ? from : start, at + LINK_WORDS_MAX * 2);
}

/** Every link in `text`, each place once. */
export function linksIn(text: string): Found[] {
  const found = new Map<string, Found>();
  for (const m of text.matchAll(ADDRESS)) {
    if (found.size >= LINKS_PER_TEXT_MAX) break;
    const to = m[1]!;
    if (!isSessionId(to)) continue;
    const query = new URLSearchParams(m[2] ?? "");
    const at = Number(query.get("at") ?? NaN);
    const seq = Number.isSafeInteger(at) && at > 0 ? at : null;
    const passage = seq === null ? null : query.get("q")?.slice(0, LINK_WORDS_MAX) || null;
    const key = JSON.stringify([to, seq, passage]);
    if (found.has(key)) continue;
    const start = text.lastIndexOf("\n", m.index) + 1;
    const end = text.indexOf("\n", m.index);
    const line = text.slice(start, end === -1 ? undefined : end);
    found.set(key, { to, seq, passage, words: readable(near(line, m.index - start)).slice(0, LINK_WORDS_MAX) });
  }
  return [...found.values()];
}

/** Whether an agent's words that a person sends as their own by pressing them hold a link, which would then be theirs. */
export const hasLink = (text: string): boolean => linksIn(text).length > 0;

// ------------------------------------------------------------------ writing them

/** `by` wrote the link: whether the agent of `from` may read `to` for it. */
function grants(sql: Sql, by: string, from: SessionRec, to: SessionRec): boolean {
  if (!by.startsWith("user:") || !isMemberId(by.slice(5))) return false;
  const reads = to.audience === "org" || by === `user:${to.owner}` || sharedWith(to).includes(by);
  return reads && mayReadSource(sql, to, from);
}

/** The links of one text; `seq`: the message's, 0 for the summary. */
function put(tx: Tx, s: SessionRec, seq: number, by: string, at: number, text: string): void {
  for (const l of linksIn(text)) {
    const to = l.to === s.id ? null : readSession(tx.sql, l.to);
    if (!to) continue;
    const reads = grants(tx.sql, by, s, to);
    const already = reads && linkedRead(tx.sql, s.id, to.id);
    tx.sql.exec(
      "INSERT INTO link (from_session, from_seq, to_session, to_seq, passage, by, words, grants, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      s.id, seq, to.id, l.seq, l.passage, by, l.words, reads ? 1 : 0, at,
    );
    if (reads && !already) tx.sendAccess(to.id);
  }
}

const linkedRead = (sql: Sql, reader: string, id: string): boolean => sql.exec("SELECT 1 FROM link WHERE from_session = ? AND to_session = ? AND grants = 1 LIMIT 1", reader, id).length > 0;

/** The links of its summary, which is replaced whole and so are they. */
export function linkSummary(tx: Tx, s: SessionRec, summary: string | null, at: number): void {
  tx.sql.exec("DELETE FROM link WHERE from_session = ? AND from_seq = 0", s.id);
  if (summary) put(tx, s, 0, `agent:${s.id}`, at, summary);
}

/** Something was written in the thread: its messages are read soon. */
export function linksOwed(tx: Tx, id: string): void {
  tx.sql.exec("INSERT INTO linked (session_id, want, live) VALUES (?, 1, 1) ON CONFLICT(session_id) DO UPDATE SET want = want + 1, live = 1, tries = 0", id);
  alarms.set(tx.sql, LINKS_DUE, tx.now);
}

/** A thread is being deleted: the links in it and to it go. */
export function forgetLinks(tx: Tx, id: string): void {
  tx.sql.exec("DELETE FROM link WHERE from_session = ? OR to_session = ?", id, id);
  tx.sql.exec("DELETE FROM linked WHERE session_id = ?", id);
}

type Behind = { session_id: string; cursor: string | null; want: number; tries: number };

/** Read what the threads that are behind have written since, some of them; the alarm is set again while any is left. */
export async function readLinks(sql: Sql, events: (sessionId: string, query: EventsQuery) => Promise<EventsPage>): Promise<void> {
  const behind = sql.exec<Behind>("SELECT session_id, cursor, want, tries FROM linked WHERE want > 0 ORDER BY live DESC, tries, rowid DESC LIMIT ?", LINK_SESSIONS_MAX);
  const failed = await Promise.all(
    behind.map(async (b) => {
      try {
        // `raw`: a message whose text is lost is a gap, and does not stop the ones after it.
        const page = await events(b.session_id, { types: ["message.received", "message.completed"], limit: LINK_EVENTS_MAX, raw: true, ...(b.cursor === null ? {} : { after: b.cursor }) });
        transact(sql, Date.now(), (tx) => take(tx, b, page));
        return false;
      } catch {
        // Left as it is, so that one log that cannot be read holds up no other; after some tries, until something is written there.
        sql.exec("UPDATE linked SET tries = tries + 1, want = CASE WHEN tries + 1 >= ? THEN 0 ELSE want END WHERE session_id = ?", LINK_READ_TRIES, b.session_id);
        return true;
      }
    }),
  );
  if (sql.exec("SELECT 1 FROM linked WHERE want > 0 LIMIT 1").length > 0) alarms.set(sql, LINKS_DUE, Date.now() + (failed.some(Boolean) ? LINK_RETRY_MS : 0));
}

function take(tx: Tx, b: Behind, page: EventsPage): void {
  const s = readSession(tx.sql, b.session_id);
  if (!s) return forgetLinks(tx, b.session_id);
  if (!page.ok) {
    // Its log was written again from an earlier point: so are its links.
    if (page.error !== "reset" || b.cursor === null) throw new Error(`links: ${page.error}`);
    tx.sql.exec("DELETE FROM link WHERE from_session = ? AND from_seq > 0", s.id);
    tx.sql.exec("UPDATE linked SET cursor = NULL WHERE session_id = ?", s.id);
    return;
  }
  // The first time: a summary written before links were kept.
  if (b.cursor === null) linkSummary(tx, s, s.page_summary, s.page_summary_at ?? tx.now);
  for (const e of page.events) {
    const said = saidIn(e);
    if (said) put(tx, s, e.seq, said.by, Date.parse(e.createdAt) || tx.now, said.text);
  }
  // Something written meanwhile has raised `want`, and is read next.
  tx.sql.exec("UPDATE linked SET cursor = ?, tries = 0, want = CASE WHEN want = ? AND ? = 0 THEN 0 ELSE want END WHERE session_id = ?", page.cursor, b.want, page.hasMore ? 1 : 0, s.id);
}

/** A person's words, another agent's, or the thread's own; not a subagent's, nor what the platform tells it. */
function saidIn(e: ApiEvent): { by: string; text: string } | null {
  const data = (e.data ?? {}) as { input?: unknown; text?: unknown; parentCallId?: unknown };
  if (e.type === "message.completed") return typeof data.text === "string" && !data.parentCallId ? { by: `agent:${e.sessionId}`, text: data.text } : null;
  const by = byOfActor(e.actor);
  if (typeof data.input !== "string" || by === null || by === "platform") return null;
  // An agent's post_thread arrives as the owner's message; its links are not the owner's.
  return { by: isPostedFor(data.input) ? "agent" : by, text: data.input };
}

// ------------------------------------------------------------------ following them

interface LinkRec {
  [column: string]: string | number | null;
  from_session: string;
  from_seq: number;
  to_session: string;
  to_seq: number | null;
  passage: string | null;
  by: string;
  words: string;
  at: number;
}

/**
 * The links in a thread and those to it, the latest first, and its highlights; null when `p` may not see it. A link from a
 * thread `p` may not see is left out, since its words are that thread's; one to such a thread has no title.
 */
export function linksOf(sql: Sql, p: Principal, sid: string): ThreadLinks | null {
  const s = readSession(sql, sid);
  if (!s || !seesSession(sql, p, s)) return null;
  const other = new Map<string, SessionRec | null>();
  const seen = (id: string): SessionRec | null => {
    if (!other.has(id)) {
      const o = readSession(sql, id);
      other.set(id, o && seesSession(sql, p, o) ? o : null);
    }
    return other.get(id)!;
  };
  const row = (l: LinkRec, id: string): LinkRow => {
    const o = seen(id);
    return { thread: { id, title: o ? nameOf(o) : null }, fromSeq: l.from_seq || null, toSeq: l.to_seq, passage: l.passage, by: l.by, words: l.words, at: iso(l.at) };
  };
  const read = (column: "from_session" | "to_session"): LinkRec[] => sql.exec<LinkRec>(`SELECT * FROM link WHERE ${column} = ? ORDER BY at DESC, rowid DESC LIMIT ?`, sid, LINKS_SHOWN_MAX);
  return {
    id: sid,
    title: nameOf(s),
    out: read("from_session").map((l) => row(l, l.to_session)),
    in: read("to_session").filter((l) => seen(l.from_session) !== null).map((l) => row(l, l.from_session)),
    highlights: sql
      .exec<{ at_seq: number; passage: string; by: string; created_at: number }>("SELECT at_seq, passage, by, created_at FROM highlight WHERE session_id = ? ORDER BY created_at DESC, id LIMIT ?", sid, LINKS_SHOWN_MAX)
      .map((h) => ({ seq: h.at_seq, passage: h.passage, by: h.by, at: iso(h.created_at) })),
  };
}
