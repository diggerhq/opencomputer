// What the mutations of areas, work and asks share (design 025, sections 8.4, 8.6): the occurrences
// they write, closing an ask, closing a helper, the turn owed to a session, and a wait that ends
// because what it waited on happened.

import type { Origin } from "../../../api-objects/objects.js";
import type { Principal } from "../../../auth/principal.js";
import { crockfordId } from "../../../ids/crockford.js";
import { readArea, readWork, type AreaRec, type AskRec, type WorkRec } from "../area-records.js";
import { parse } from "../parse-json.js";
import { readSession, type SessionRec } from "../records.js";
import { summaryOf, working } from "../summary.js";
import type { Tx } from "../tx.js";
import type { Changes } from "./changes.js";

export const LINE_MAX = 200;
export const WHY_MAX = 300;

/** A line as given: trimmed, and null unless it has 1 to `max` characters. */
export function lineOf(v: unknown, max = LINE_MAX): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t.length >= 1 && t.length <= max ? t : null;
}

/** An instant a client sent (ISO 8601), as milliseconds; null when it is not one. */
export function instantOf(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v !== "string" || v.length > 40) return null;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? ms : null;
}

/** An occurrence of a piece of work, keyed `<workId>:org:<version>:<kind>` unless `key` is given (025, section 8.6). */
export function occurWork(tx: Tx, w: Pick<WorkRec, "id" | "session_id" | "area_id" | "audience">, kind: string, by: string | null, key?: string): boolean {
  return tx.occur({ key: key ?? `${w.id}:org:${tx.version()}:${kind}`, kind, sessionId: w.session_id, workId: w.id, areaId: w.area_id, by, audience: w.audience });
}

const ASK_KINDS = { open: "ask.raised", answered: "ask.answered", withdrawn: "ask.withdrawn", void: "ask.void" } as const;

/** An ask's occurrence for the state it is now in, keyed `<askId>:org:<version>:<state>`. */
export function occurAsk(tx: Tx, a: Pick<AskRec, "id" | "session_id" | "work_id" | "area_id" | "audience">, state: keyof typeof ASK_KINDS, by: string | null): boolean {
  const areaId = a.area_id ?? (a.work_id ? (readWork(tx.sql, a.work_id)?.area_id ?? null) : null);
  return tx.occur({ key: `${a.id}:org:${tx.version()}:${state}`, kind: ASK_KINDS[state], sessionId: a.session_id, workId: a.work_id, areaId, askId: a.id, by, audience: a.audience });
}

/**
 * Withdraw an open ask. Through `ch` when the op that withdraws it gives it back on undo (`work.end`).
 * False when it was not open.
 */
export function withdrawAsk(tx: Tx, a: AskRec, by: string, ch?: Changes): boolean {
  if (a.state !== "open") return false;
  if (ch) ch.set("ask", a.id, { state: "withdrawn", closed_at: tx.now });
  else {
    tx.sql.exec("UPDATE ask SET state = 'withdrawn', closed_at = ? WHERE id = ?", tx.now, a.id);
    tx.stamp("ask", a.id);
  }
  occurAsk(tx, a, "withdrawn", by);
  waitHappened(tx, { ask: a.id });
  return true;
}

/** Withdraw the open asks a WHERE over `ask` names. Their ids. */
export function withdrawAsks(tx: Tx, where: string, args: unknown[], by: string, ch?: Changes): string[] {
  const out: string[] = [];
  for (const a of tx.sql.exec<AskRec>(`SELECT * FROM ask WHERE state = 'open' AND ${where}`, ...args)) if (withdrawAsk(tx, a, by, ch)) out.push(a.id);
  return out;
}

/** Stop what a session is doing: an interrupt of its running turn, when it has one. */
export function stopTurn(tx: Tx, s: SessionRec): void {
  if (working(summaryOf(s))) tx.interrupt(s.id);
}

/** Close a helper: `closed_at`, and its running turn is interrupted. False when it was closed already. */
export function closeHelper(tx: Tx, s: SessionRec): boolean {
  if (s.closed_at !== null) return false;
  tx.sql.exec("UPDATE session SET closed_at = ? WHERE id = ?", tx.now, s.id);
  tx.stamp("session", s.id);
  stopTurn(tx, s);
  return true;
}

/** The open helpers a session started, and theirs. */
export function helpersUnder(tx: Tx, sessionId: string): SessionRec[] {
  return tx.sql.exec<SessionRec>(
    `WITH RECURSIVE under(id, depth) AS (
       SELECT id, 1 FROM session WHERE parent_session = ?
       UNION ALL SELECT s.id, under.depth + 1 FROM session s JOIN under ON s.parent_session = under.id WHERE under.depth < 20)
     SELECT s.* FROM session s JOIN under ON under.id = s.id`,
    sessionId,
  );
}

/** A member as the author of a turn Org owes for them: who they are, with no credential. */
export function personPrincipal(org: string, member: string): Principal {
  return { org, subject: member, kind: "member", via: "app", scopes: [], audiences: ["org", `member:${member}`], admin: false, credential: { id: "org", expiresAt: null } };
}

/** A turn owed to a session, queued behind what it is doing: from `as`, else the platform. Its id. */
export function oweTurn(tx: Tx, sessionId: string, text: string, as?: Principal, id: string = crockfordId("tn", 12)): string {
  tx.accept(sessionId, { id, kind: "turn", body: { input: text, ifBusy: "queue" } }, as ? { ...as, credential: { id: "org", expiresAt: null } } : undefined);
  return id;
}

/**
 * A wait that ends because what it waited on happened (025, section 8.7, "Wait over, by event"):
 * called by the mutation that changes the awaited thing. Clears the wait, writes `work.waited` and
 * owes the work's session a platform turn.
 */
export function waitHappened(tx: Tx, on: { work: string } | { ask: string } | { result: string; state: string | null }): void {
  const [path, id] = "work" in on ? ["$.on.work", on.work] : "ask" in on ? ["$.on.ask", on.ask] : ["$.on.result", on.result];
  const waiting = tx.sql.exec<WorkRec>("SELECT * FROM work WHERE ended_at IS NULL AND wait IS NOT NULL AND json_valid(wait) AND json_extract(wait, ?) = ?", path, id);
  for (const w of waiting) {
    const wait = parse<{ line?: string; on?: { state?: string } }>(w.wait, {});
    // A result's wait names a state, or none: then any change is what it waited for.
    if ("result" in on && wait.on?.state !== undefined && wait.on.state !== on.state) continue;
    endWait(tx, w, `What you were waiting for has happened: ${wait.line ?? ""}.`);
  }
}

/** Clear a work's wait, write `work.waited` (once per `state_at`) and owe its session the platform's turn. */
export function endWait(tx: Tx, w: WorkRec, text: string): boolean {
  tx.sql.exec("UPDATE work SET wait = NULL, wait_at = NULL WHERE id = ?", w.id);
  tx.stamp("work", w.id);
  if (!occurWork(tx, w, "work.waited", "rule:follow", `${w.id}:wait:${w.state_at ?? 0}`)) return false;
  if (readSession(tx.sql, w.session_id)) oweTurn(tx, w.session_id, text);
  return true;
}

/** What a new session takes from its owner's others: their name and email, and where they came from. */
export function ownerFacts(tx: Tx, owner: string, p: Principal, person?: { name: string | null; email: string | null }): { name: string | null; email: string | null; origin: Origin } {
  const last = tx.sql.exec<{ owner_name: string | null; owner_email: string | null; origin: string }>("SELECT owner_name, owner_email, origin FROM session WHERE owner = ? ORDER BY created_at DESC LIMIT 1", owner)[0];
  const from = parse<Origin>(last?.origin, { type: "api", client: null, slack: null });
  const mine = (p.kind === "member" || p.kind === "key") && p.subject === owner;
  return {
    name: (mine ? person?.name : null) ?? last?.owner_name ?? null,
    email: (mine ? person?.email : null) ?? last?.owner_email ?? null,
    origin: { type: mine ? p.via : from.type === "slack" ? "api" : from.type, client: null, slack: null },
  };
}

/** The audience and writers a new piece of work's session has: the organization's default for the API (spec 36.2). */
export function defaultAccess(tx: Tx, owner: string): { audience: string; writers: "members" | string[] } {
  const org = tx.sql.exec<{ v: string | null }>("SELECT api_access_default AS v FROM meta WHERE k = 1")[0]?.v === "org";
  return org ? { audience: "org", writers: "members" } : { audience: `member:${owner}`, writers: [`user:${owner}`] };
}

/** The organization's id, as Org last saw it. */
export const orgOf = (tx: Tx): string => tx.sql.exec<{ org: string | null }>("SELECT org FROM meta WHERE k = 1")[0]?.org ?? "";

/** The area of a piece of work. */
export const areaOf = (tx: Tx, w: Pick<WorkRec, "area_id">): AreaRec | null => readArea(tx.sql, w.area_id);
