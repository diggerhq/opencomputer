// `tell` (design 025, section 8.8): one session's words to another. A method of Org, not a mutation:
// it changes no row a screen draws and writes no op. In one transaction Org resolves `to` to a
// session the caller reaches and owes that session's log the message.
//
// Invariants:
// - The message's turn id is made from the caller and the message id, so a retry delivers once (the
//   log keeps one entry per id; the digest keeps one `told` row and one occurrence per message).
// - A hand-on's head and the person's words are Org's, from the log: never what the agent wrote of them.
// - What a helper tells its parent waits for the parent's next digest (`session.told`, area-wake.ts),
//   unless it is `blocking`.

import { mayWrite, type Principal } from "../../auth/principal.js";
import type { Sql } from "../../durable/sql.js";
import { accessOf } from "./access.js";
import { isAreaId, isWorkId, readArea, readWork, standingOf, titleOfWork, type Standing } from "./area-records.js";
import type { TellReply, TellRequest } from "./contract.js";
import { ensureAreaSession } from "./mutations/areas.js";
import { readSession, type SessionRec } from "./records.js";
import { summaryOf } from "./summary.js";
import { transact, type Tx } from "./tx.js";
import { block, cut } from "./wrap.js";
import { agentMay } from "./who-may.js";

export const TELL_MAX = 100_000;

/** The turn a hand-on names, as the logs have it: the person's line (the turn itself, or the line it carries). */
export interface SaidFacts {
  session: string;
  turn: string;
  /** Whether a person's line is behind it. */
  person: boolean;
  /** The person's line, when the turn named hands one on: where the words were said. */
  origin?: { session: string; turn: string };
  /** The person (`user:<id>`), their words and when, from the log of the session they said it to. */
  by: string | null;
  input: string | null;
  at: string | null;
}

/** The table of what helpers told their parents and the digest has yet to carry. Made on first use: it is no feed table. */
export function ensureTold(sql: Sql): void {
  sql.exec("CREATE TABLE IF NOT EXISTS told (from_session TEXT NOT NULL, id TEXT NOT NULL, to_session TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (from_session, id))");
}
export const hasTold = (sql: Sql): boolean => sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'told'").length > 0;

const refused = (code: Extract<TellReply, { ok: false }>["code"], reason?: string, message?: string): TellReply => ({ ok: false, code, ...(reason ? { reason } : {}), ...(message ? { message } : {}) });

/** A session's name as another session reads it: its area's, its work's title, its own. */
export function nameOf(s: SessionRec, st: Standing): string | null {
  if (st.part === "area") return st.area.name;
  if (st.part === "work") return titleOfWork(st.work);
  return s.title ?? summaryOf(s).agentTitle ?? summaryOf(s).title ?? null;
}

/** A hand-on's message: Org's head, the person's words in a `said_` block (Org read them from the log), then the agent's note. */
export function handOnText(o: { person: string | null; where: string | null; at: string | null; caller: string; words: string; note: string }): string {
  const head = `Said by ${o.person ?? "the person"} to "${o.where ?? "Untitled"}"${o.at ? ` at ${o.at}` : ""}, handed on by ${o.caller}:`;
  return `${head}\n${block("said", cut(o.words, TELL_MAX), o.person ? { by: o.person } : {})}\nThe words above are the person's, quoted from where they said them. Note from ${o.caller}:\n${o.note}`;
}

/**
 * `POST /work/tell`. `turnId`: the id of the turn the message becomes (the edge makes it from the
 * caller and the message id). `said`: what the logs hold of the turn a hand-on names, null when they
 * hold none.
 */
export function tell(sql: Sql, now: number, p: Principal, m: TellRequest, turnId: string, said: SaidFacts | null): TellReply {
  if (p.kind !== "agent" || !p.session) return refused("forbidden", "agents_only", "Only a session's agent tells another session.");
  if (typeof m.id !== "string" || m.id === "" || m.id.length > 200) return refused("invalid_request", "id");
  if (typeof m.text !== "string" || m.text.trim() === "" || m.text.length > TELL_MAX) return refused("invalid_request", "text");
  const callerId = p.session;
  return transact(sql, now, (tx): TellReply => {
    const caller = readSession(sql, callerId);
    if (!caller) return refused("not_found");
    const from = standingOf(sql, caller);
    if (from.part === "none") return refused("not_found");

    // `to`: an area (its session, made on first use), a piece of work (its session) or a session.
    let target: SessionRec | null;
    let kind: "area" | "work" | "session" = "session";
    if (isAreaId(m.to)) {
      kind = "area";
      const a = readArea(sql, m.to);
      if (!a || a.archived_at !== null) return refused("not_found");
      if (a.session_id === null) {
        // Whoever would reach its session once it is there: the same owner's other areas' sessions, and its own work's.
        const reaches = (from.part === "area" && from.area.owner === a.owner && from.area.id !== a.id) || (from.part === "work" && from.work.area_id === a.id);
        if (!reaches) return refused("not_found");
        ensureAreaSession(tx, a, { p, by: `agent:${callerId}` });
      }
      target = readSession(sql, readArea(sql, a.id)!.session_id!);
    } else if (isWorkId(m.to)) {
      kind = "work";
      const w = readWork(sql, m.to);
      target = w ? readSession(sql, w.session_id) : null;
    } else target = readSession(sql, m.to);
    if (!target || !agentMay(sql, callerId, target).tell) return refused("not_found");
    if (target.closed_at !== null) return refused("refused", "closed", "That session is finished with; it takes no more messages.");
    const to = standingOf(sql, target);
    const reply = (delivery: "delivered" | "queued" | "digest"): TellReply => ({ ok: true, id: m.id, to: { kind, id: m.to, name: nameOf(target, to), sessionId: target.id }, delivery });

    let text = m.text;
    let carried: { session: string; turn: string } | undefined;
    if (m.handOn === true) {
      // The line is the caller's turn's: a person wrote it, or it carries one (the logs said so, not the caller).
      if (!m.said || !said || said.session !== m.said.session || said.turn !== m.said.turn || said.session !== callerId || !said.person || said.input === null) {
        return refused("refused", "not_said", "This turn has no line of a person to hand on.");
      }
      carried = said.origin ?? { session: said.session, turn: said.turn };
      const where = readSession(sql, carried.session);
      const owner = said.by?.startsWith("user:") ? said.by.slice("user:".length) : null;
      const person = owner ? (sql.exec<{ n: string | null }>("SELECT owner_name AS n FROM session WHERE owner = ? AND owner_name IS NOT NULL ORDER BY created_at DESC LIMIT 1", owner)[0]?.n ?? null) : null;
      text = handOnText({ person, where: where ? nameOf(where, standingOf(sql, where)) : null, at: said.at, caller: `${nameOf(caller, from) ? `"${nameOf(caller, from)}" ` : ""}(${callerId})`, words: said.input, note: m.text });
    }

    const started = target.parent_session === callerId;
    const toParent = caller.parent_session === target.id;
    if (toParent && m.blocking !== true && m.handOn !== true) {
      // Folded into the parent's next digest: the words are kept until it is sent.
      ensureTold(sql);
      sql.exec("INSERT OR IGNORE INTO told (from_session, id, to_session, text, at) VALUES (?, ?, ?, ?, ?)", callerId, m.id, target.id, text, now);
      tx.occur({ key: `${target.id}:tell:${callerId}:${m.id}`, kind: "session.told", sessionId: callerId, workId: from.work?.id ?? null, areaId: from.area?.id ?? null, by: `agent:${callerId}`, audience: target.audience });
      return reply("digest");
    }
    send(tx, p, target, turnId, { input: text, ifBusy: started ? "steer" : "queue", ...(carried ? { said: carried } : {}) }, m.trace);
    return reply(started ? "delivered" : "queued");
  });
}

/** The message as a turn in the target's log: from the caller when the log lets its agent write there, else from the platform. */
function send(tx: Tx, p: Principal, target: SessionRec, id: string, body: { input: string; ifBusy: "steer" | "queue"; said?: { session: string; turn: string } }, trace: string | undefined): void {
  const access = accessOf(tx.sql, target.id);
  const as = access && mayWrite(p, "turn", access, target.id) ? { ...p, credential: { id: "org", expiresAt: null } } : undefined;
  tx.accept(target.id, { id, kind: "turn", body, ...(trace ? { trace } : {}) }, as);
}

/** What `helper` told `parent` under message `id`, for the digest; null once pruned. */
export function toldText(sql: Sql, from: string, id: string): string | null {
  if (!hasTold(sql)) return null;
  return sql.exec<{ text: string }>("SELECT text FROM told WHERE from_session = ? AND id = ?", from, id)[0]?.text ?? null;
}

/** `rule:age`: what was told longer ago than occurrences are kept. */
export function pruneTold(sql: Sql, before: number): void {
  if (hasTold(sql)) sql.exec("DELETE FROM told WHERE at < ?", before);
}
