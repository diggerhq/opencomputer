// The mutations of a session among areas and work (design 025, section 8.4): `session.start` (a
// helper), `session.stop`, `session.rename`, `session.writers`, `session.access`, `session.delete`.
//
// A helper is a session another session started: it has `parent_session`, and its parent's work.
// It is closed (`closed_at`), not ended; only work ends.

import type { Principal } from "../../../auth/principal.js";
import { isSessionId, mintId } from "../../../ids/session-ids.js";
import { areaOfSession, helpersOfArea, isWorkId, readWork, standingOf, workOfSession } from "../area-records.js";
import { isPerson } from "../audience.js";
import { AREA_HELPERS_MAX, HELPERS_MAX } from "../limits.js";
import { parse } from "../parse-json.js";
import { readSession, type SessionRec } from "../records.js";
import { setAccess } from "../session-access.js";
import { emptySummary, summaryOf } from "../summary.js";
import { titleFrom } from "../title.js";
import type { Tx } from "../tx.js";
import { agentMay, isMember, ownsSession, reach, seesSession } from "../who-may.js";
import { closeHelper, lineOf, stopTurn, WHY_MAX } from "./area-effects.js";
import { byFor } from "./args.js";
import { Changes } from "./changes.js";
import { applied, refuse, type MutationFn, type MutationRefusal } from "./outcome.js";
import { dispatch } from "./registry.js";
import { removeSession } from "./remove-session.js";
import type { MutationName } from "./table.js";
import { TITLE_MAX } from "./work-items.js";

export const TASK_MAX = 100_000;
export const TOO_MANY_HELPERS = "10 sessions you started are still open. You are woken when one ends a turn; wait for that, stop one you no longer need, or do this part yourself.";
export const TOO_MANY_AREA_HELPERS = "An area keeps at most 3 helpers open. If this needs more than that, it is work: start_work.";

const isRefusal = (v: object): v is MutationRefusal => "ok" in v && (v as { ok: unknown }).ok === false;

/** The session a caller names, when it may see it. `wk_…` names the work's own session. */
function sessionFor(tx: Tx, p: Principal, sid: unknown): SessionRec | MutationRefusal {
  let id = sid;
  if (isWorkId(sid)) id = readWork(tx.sql, sid)?.session_id;
  if (typeof id !== "string" || !/^cs_[0-9A-Za-z]{4,40}$/.test(id)) return refuse(isWorkId(sid) ? "not_found" : "invalid_request", isWorkId(sid) ? "not_found" : "sid");
  const s = readSession(tx.sql, id);
  if (!s || !seesSession(tx.sql, p, s)) return refuse("not_found");
  return s;
}

/** The area a session's ops are listed under. */
const areaIdOf = (tx: Tx, s: SessionRec): string | null => standingOf(tx.sql, s).area?.id ?? null;

const sessionStart: MutationFn = (tx, p, args) => {
  const { parent, task } = args;
  if (typeof parent !== "string" || !isSessionId(parent)) return refuse("invalid_request", "parent");
  if (typeof task !== "string" || task.trim() === "" || task.length > TASK_MAX) return refuse("invalid_request", "task");
  if (args.briefPath !== undefined && args.briefPath !== null && (typeof args.briefPath !== "string" || args.briefPath.length > 1000)) return refuse("invalid_request", "briefPath");
  const title = args.title === undefined || args.title === null || args.title === "" ? null : lineOf(args.title, TITLE_MAX);
  if (title === null && typeof args.title === "string" && args.title !== "") return refuse("invalid_request", "title");
  if (args.model !== undefined && args.model !== null && (typeof args.model !== "string" || args.model.length > 100)) return refuse("invalid_request", "model");
  if (args.sid !== undefined && args.sid !== null && !isSessionId(args.sid)) return refuse("invalid_request", "sid");
  // Any session, for itself.
  if (!(p.kind === "platform" || (p.kind === "agent" && p.session === parent))) return refuse("not_found");
  const from = readSession(tx.sql, parent);
  if (!from) return refuse("not_found");
  const st = standingOf(tx.sql, from);
  if (from.closed_at !== null || st.work?.ended_at != null || (st.part === "area" && st.area.archived_at !== null)) return refuse("refused", "ended");
  if (st.work === null && st.area !== null && st.area.session_id !== null) {
    // An area's session and its helpers share the area's few.
    if (helpersOfArea(tx.sql, st.area.session_id).filter((h) => h.closed_at === null).length >= AREA_HELPERS_MAX) return refuse("refused", "too_many_helpers", { message: TOO_MANY_AREA_HELPERS });
  } else {
    const open = tx.sql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM session WHERE parent_session = ? AND closed_at IS NULL", parent)[0]!.c;
    if (open >= HELPERS_MAX) return refuse("refused", "too_many_helpers", { message: TOO_MANY_HELPERS });
  }
  const id = (args.sid as string | undefined) ?? mintId("cs");
  if (readSession(tx.sql, id)) return refuse("taken");
  const by = byFor(p, args);
  const named = title ?? titleFrom(task);
  tx.addSession({
    id,
    owner: from.owner,
    ownerName: from.owner_name,
    ownerEmail: from.owner_email,
    origin: { ...parse(from.origin, { type: "api" as const, client: null, slack: null }), slack: null },
    machine: from.machine,
    createdBy: by,
    title,
    titleBy: title === null ? null : by,
    writers: parse<"members" | string[]>(from.writers, "members"),
    summary: emptySummary({ model: (args.model as string | undefined) ?? undefined }, title === null ? named : null),
    audience: from.audience,
    workId: st.work?.id ?? null,
    parentSession: parent,
  });
  const brief = typeof args.briefPath === "string" && args.briefPath !== "" ? `${task}\n\nYour brief is at ${args.briefPath}.` : task;
  tx.start(id, { firstInput: brief, as: p.kind === "platform" ? undefined : p });
  tx.sendAccess(id);
  tx.sendAccess(parent);
  tx.owe({ group: id, call: "usage.created", body: { sessionId: id, createdAt: tx.now } });
  const op = new Changes(tx, by).areaOp({ name: "session.start", args: { sid: id, parent, title: named }, sessionId: id, workId: st.work?.id ?? null, areaId: st.area?.id ?? null, audience: from.audience, inverse: null, person: false });
  return applied({ sid: id, title: named, op });
};

/** Whether `p` may stop a session: a writer, the session that started it, a session `agentMay` lets stop it. */
function mayStop(tx: Tx, p: Principal, s: SessionRec): boolean {
  if (p.kind === "platform") return true;
  if (p.kind === "agent") return p.session !== undefined && (s.parent_session === p.session || agentMay(tx.sql, p.session, s).stop);
  // A person: a writer; the answer to a product ask stops as its person, who owns the area.
  if (reach(tx.sql, p, s) === "write") return true;
  return tx.causeAsk !== null && standingOf(tx.sql, s).area?.owner === p.subject;
}

const sessionStop: MutationFn = (tx, p, args) => {
  const s = sessionFor(tx, p, args.sid);
  if (isRefusal(s)) return s;
  const why = args.why === undefined || args.why === null || args.why === "" ? null : lineOf(args.why, WHY_MAX);
  if (why === null && typeof args.why === "string" && args.why !== "") return refuse("invalid_request", "why");
  if (!mayStop(tx, p, s)) return refuse("not_found");
  const by = byFor(p, args);
  const st = standingOf(tx.sql, s);
  // A helper is closed, and what it started with it; any other session only stops what it is doing.
  if (st.part === "helper") {
    for (const h of tx.sql.exec<SessionRec>(
      `WITH RECURSIVE under(id, depth) AS (SELECT id, 1 FROM session WHERE parent_session = ?
         UNION ALL SELECT x.id, under.depth + 1 FROM session x JOIN under ON x.parent_session = under.id WHERE under.depth < 20)
       SELECT x.* FROM session x JOIN under ON under.id = x.id`,
      s.id,
    ))
      closeHelper(tx, h);
    closeHelper(tx, s);
    if (s.parent_session) tx.sendAccess(s.parent_session);
  } else stopTurn(tx, s);
  const name = s.title ?? (st.part === "area" ? st.area.name : null) ?? summaryOf(s).agentTitle ?? summaryOf(s).title ?? s.id;
  const op = new Changes(tx, by).areaOp({ name: "session.stop", args: { sid: s.id, name }, sessionId: s.id, workId: st.work?.id ?? null, areaId: st.area?.id ?? null, why, audience: s.audience, inverse: null, person: isMember(p) });
  return applied({ name, sid: s.id, closed: st.part === "helper", op });
};

const sessionRename: MutationFn = (tx, p, args, edge) => {
  const s = sessionFor(tx, p, args.sid);
  if (isRefusal(s)) return s;
  // A work's session is named as its work.
  const w = workOfSession(tx.sql, s.id);
  if (w) return dispatch(tx, p, "work.rename", { workId: w.id, title: args.title }, edge);
  const area = areaOfSession(tx.sql, s.id);
  if (area) return dispatch(tx, p, "area.rename", { areaId: area.id, name: args.title }, edge);
  const title = lineOf(args.title, TITLE_MAX);
  if (title === null) return refuse("invalid_request", "title");
  const writer = p.kind === "platform" || (isMember(p) && reach(tx.sql, p, s) === "write");
  const parent = p.kind === "agent" && s.parent_session === p.session;
  if (!(writer || parent)) return refuse("not_found");
  if (p.kind === "agent" && isPerson(s.title_by)) return refuse("refused", "user_set");
  const by = byFor(p, args);
  const ch = new Changes(tx, by);
  ch.set("session", s.id, { title, title_by: by });
  const op = ch.areaOp({ name: "session.rename", args: { sid: s.id, title }, sessionId: s.id, workId: s.work_id, areaId: areaIdOf(tx, s), audience: s.audience, person: isMember(p) });
  return applied({ op });
};

const owner = (p: Principal, s: SessionRec): boolean => p.kind === "platform" || ownsSession(p, s) || (isMember(p) && p.admin);

const sessionWriters: MutationFn = (tx, p, args) => {
  const w = args.writers;
  const valid = w === "members" || (Array.isArray(w) && w.length <= 100 && w.every((x) => typeof x === "string" && /^user:.+$/.test(x)));
  if (!valid) return refuse("invalid_request", "writers");
  const s = sessionFor(tx, p, args.sid);
  if (isRefusal(s)) return s;
  if (!owner(p, s)) return refuse("not_found");
  // Every member, or the owner with the people named: the audience of every row tied to it follows.
  const people = w === "members" ? [] : [...new Set((w as string[]).map((x) => x.slice(5)))].filter((m) => m !== s.owner);
  setAccess(tx, s, w === "members" ? { mode: "org", people: [] } : people.length > 0 ? { mode: "people", people } : { mode: "owner", people: [] });
  moveWork(tx, s);
  const op = new Changes(tx, byFor(p, args)).areaOp({ name: "session.writers", args: { sid: s.id, writers: w }, sessionId: s.id, workId: s.work_id, areaId: areaIdOf(tx, s), audience: readSession(tx.sql, s.id)!.audience, inverse: null, person: true });
  return applied({ op });
};

const sessionAccess: MutationFn = (tx, p, args) => {
  if (args.mode !== "owner" && args.mode !== "org") return refuse("invalid_request", "mode");
  const s = sessionFor(tx, p, args.sid);
  if (isRefusal(s)) return s;
  if (!owner(p, s)) return refuse("not_found");
  // An area's session is its owner's alone.
  if (areaOfSession(tx.sql, s.id) && args.mode !== "owner") return refuse("refused", "area_session");
  setAccess(tx, s, { mode: args.mode, people: [] });
  moveWork(tx, s);
  const op = new Changes(tx, byFor(p, args)).areaOp({ name: "session.access", args: { sid: s.id, mode: args.mode }, sessionId: s.id, workId: s.work_id, areaId: areaIdOf(tx, s), audience: readSession(tx.sql, s.id)!.audience, inverse: null, person: true });
  return applied({ op });
};

/** A work's session read by other people: its helpers are read by the same, and so are the work's ops. */
function moveWork(tx: Tx, s: SessionRec): void {
  const w = workOfSession(tx.sql, s.id);
  if (!w) return;
  const now = readSession(tx.sql, s.id)!;
  if (now.audience === s.audience) return;
  for (const h of tx.sql.exec<SessionRec>("SELECT * FROM session WHERE work_id = ? AND id <> ?", w.id, s.id)) {
    setAccess(tx, h, { mode: now.audience === "org" ? "org" : "owner", people: [] });
  }
  for (const r of tx.sql.exec<{ id: string }>("UPDATE op SET audience = ?, version = ? WHERE work_id = ? AND audience = ? RETURNING id", now.audience, tx.version(), w.id, s.audience)) tx.gone("op", r.id, [s.audience]);
}

const sessionDelete: MutationFn = (tx, p, args) => {
  const s = sessionFor(tx, p, args.sid);
  if (isRefusal(s)) return s;
  if (!(p.kind === "platform" || ownsSession(p, s))) return refuse("not_found");
  // Work and areas are ended and archived, never deleted from under their rows.
  if (workOfSession(tx.sql, s.id) || areaOfSession(tx.sql, s.id)) return refuse("refused", "has_work");
  for (const a of tx.sql.exec<{ id: string }>("SELECT id FROM ask WHERE session_id = ?", s.id)) tx.remove("ask", a.id);
  tx.sql.exec("UPDATE session SET parent_session = NULL WHERE parent_session = ?", s.id);
  removeSession(tx, s);
  if (s.parent_session) tx.sendAccess(s.parent_session);
  return applied();
};

export const SESSION_MUTATIONS = {
  "session.start": sessionStart,
  "session.stop": sessionStop,
  "session.rename": sessionRename,
  "session.writers": sessionWriters,
  "session.access": sessionAccess,
  "session.delete": sessionDelete,
} satisfies Partial<Record<MutationName, MutationFn>>;
