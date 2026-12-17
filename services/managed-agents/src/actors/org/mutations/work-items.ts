// The mutations of a piece of work (design 025, section 8.4): `work.start`, `work.report`,
// `work.finish`, `work.end`, `work.reopen`, `work.move`, `work.rename`, `work.keep`, `work.decided`,
// `work.reorder`.
//
// Work is a row beside its session, which never changes. Only its own session reports, finishes and
// records a decision; only a person (or a rule, or an answer that applies it) ends it. Every change a
// person may take back is an op written through `Changes`; `undo` replays it.

import type { Principal } from "../../../auth/principal.js";
import { isId, mintId } from "../../../ids/session-ids.js";
import { overviewWork } from "../area-reads.js";
import { areaAudience, defaultArea, isAreaId, isWorkId, readArea, readAsk, readWork, type AreaRec, type WorkRec } from "../area-records.js";
import { isPerson } from "../audience.js";
import type { EdgeFacts } from "../contract.js";
import { feedRow, forClient } from "../feed-rows.js";
import { AREA_STARTS_MAX, DAY_MS, HEAR_NEXT_MAX_MS, WAIT_ON_MS } from "../limits.js";
import { readSession, type Raw } from "../records.js";
import { emptySummary } from "../summary.js";
import { titleFrom } from "../title.js";
import type { Tx } from "../tx.js";
import { isAreaSession, isMember, isWorkSession, ownsArea, reach, seesWork, writesWork } from "../who-may.js";
import { closeHelper, defaultAccess, instantOf, lineOf, occurWork, ownerFacts, stopTurn, waitHappened, WHY_MAX, withdrawAsks } from "./area-effects.js";
import { isRefusal } from "./areas.js";
import { byFor } from "./args.js";
import { Changes } from "./changes.js";
import { applied, refuse, type MutationFn, type MutationRefusal } from "./outcome.js";
import type { MutationName } from "./table.js";
import { firstMachine } from "./track-agent.js";

export const TITLE_MAX = 120;
export const BRIEF_MAX = 100_000;

/** The refusals a model reads (025, section 8.9). */
export const TOO_MUCH_WORK =
  "This area has started 20 pieces of work in a day that nobody asked for. Ask for the next one instead: ask, kind choose, with apply work.start on the option that starts it.";

/** The work a caller names, when it may see it; else the refusal. */
export function workFor(tx: Tx, p: Principal, workId: unknown): WorkRec | MutationRefusal {
  if (!isWorkId(workId)) return refuse("invalid_request", "workId");
  const w = readWork(tx.sql, workId);
  if (!w || !seesWork(tx.sql, p, w)) return refuse("not_found");
  return w;
}

/** The work's row as a client reads it. */
export const workRow = (tx: Tx, id: string): unknown => forClient(feedRow("work", readWork(tx.sql, id) as unknown as Raw));

/**
 * Whether a person caused this call (025, section 8.4, "A start caused by a person"): a person made
 * it, an answer applies it, the turn it was made in is a person's, or it hands on what a person said.
 * A `said` the edge did not find a person's turn behind is `refused not_said`.
 */
export function causedByPerson(tx: Tx, p: Principal, args: Record<string, unknown>, edge: EdgeFacts): boolean | MutationRefusal {
  if (p.kind !== "agent") return true;
  if (tx.causeAsk !== null) return true;
  const said = saidOf(args.said);
  if (args.said !== undefined && args.said !== null) {
    if (!said) return refuse("invalid_request", "said");
    const fact = edge.said;
    if (!fact || fact.session !== said.session || fact.turn !== said.turn || !fact.person) return refuse("refused", "not_said");
    const from = readSession(tx.sql, said.session);
    if (!from || reach(tx.sql, p, from) === "nothing") return refuse("refused", "not_said");
    return true;
  }
  return tx.cause?.person === true;
}

/** `said` as the design has it, `{ session, turn }`; the runner's older `{ sid, turnId }` is read the same. */
export function saidOf(v: unknown): { session: string; turn: string } | null {
  if (typeof v !== "object" || v === null) return null;
  const o = v as Record<string, unknown>;
  const session = o.session ?? o.sid;
  const turn = o.turn ?? o.turnId;
  return isId("cs", session) && typeof turn === "string" && /^tn_[0-9a-z]{4,40}$/.test(turn) ? { session, turn } : null;
}

// ------------------------------------------------------------------ start

const workStart: MutationFn = (tx, p, args, edge) => {
  const brief = args.brief;
  if (typeof brief !== "string" || brief.trim() === "" || brief.length > BRIEF_MAX) return refuse("invalid_request", "brief");
  const title = args.title === undefined || args.title === null || args.title === "" ? null : lineOf(args.title, TITLE_MAX);
  if (title === null && typeof args.title === "string" && args.title !== "") return refuse("invalid_request", "title");
  const why = args.why === undefined || args.why === null ? null : lineOf(args.why, WHY_MAX);
  if (why === null && args.why !== undefined && args.why !== null) return refuse("invalid_request", "why");
  for (const k of ["model", "mode"] as const) if (args[k] !== undefined && args[k] !== null && (typeof args[k] !== "string" || (args[k] as string).length > 100)) return refuse("invalid_request", k);
  if (args.turnId !== undefined && args.turnId !== null && !isId("tn", args.turnId)) return refuse("invalid_request", "turnId");
  if (args.attachments !== undefined && args.attachments !== null && !Array.isArray(args.attachments)) return refuse("invalid_request", "attachments");

  // Where: the area named, or a person's default area.
  let area: AreaRec | null;
  if (args.areaId === undefined || args.areaId === null) {
    if (!isMember(p)) return refuse("invalid_request", "areaId");
    area = defaultArea(tx, p.subject);
  } else {
    if (!isAreaId(args.areaId)) return refuse("invalid_request", "areaId");
    area = readArea(tx.sql, args.areaId);
  }
  // Its owner, the area's own session, or the answerer of an ask that applies it (who is its owner).
  if (!area || !(ownsArea(p, area) || isAreaSession(p, area))) return refuse("not_found");
  if (area.archived_at !== null) return refuse("refused", "archived");
  const person = causedByPerson(tx, p, args, edge);
  if (typeof person !== "boolean") return person;
  const by = byFor(p, args);
  if (!person) {
    const started = tx.sql.exec<{ c: number }>(
      `SELECT COUNT(*) AS c FROM op o JOIN work w ON w.id = o.work_id
        WHERE o.name = 'work.start' AND o.by = ? AND o.at > ? AND w.ended_at IS NULL AND json_extract(o.fields, '$.person') IS NOT 1`,
      by,
      tx.now - DAY_MS,
    )[0]!.c;
    if (started >= AREA_STARTS_MAX) return refuse("refused", "too_much_work", { message: TOO_MUCH_WORK });
  }

  // The work's id is its session's with another prefix (`workIdOf`), so either gives the other.
  if (args.workId !== undefined && args.workId !== null && !(typeof args.workId === "string" && isId("cs", `cs_${args.workId.slice(3)}`) && args.workId.startsWith("wk_"))) return refuse("invalid_request", "workId");
  const sessionId = args.workId ? `cs_${(args.workId as string).slice(3)}` : mintId("cs");
  const workId = `wk_${sessionId.slice(3)}`;
  if (readWork(tx.sql, workId) || readSession(tx.sql, sessionId)) return refuse("taken");

  const facts = ownerFacts(tx, area.owner, p, edge.person);
  const access = defaultAccess(tx, area.owner);
  const session = tx.addSession({
    id: sessionId,
    owner: area.owner,
    ownerName: facts.name,
    ownerEmail: facts.email,
    origin: facts.origin,
    machine: firstMachine(tx),
    createdBy: by,
    title,
    titleBy: title === null ? null : by,
    writers: access.writers,
    summary: emptySummary({ model: (args.model as string | undefined) ?? undefined, mode: (args.mode as string | undefined) ?? undefined }, title === null ? titleFrom(brief) : null),
    audience: access.audience,
    workId,
  });
  // New work is first in its area.
  const first = tx.sql.exec<{ at: number | null }>("SELECT MIN(position) AS at FROM work WHERE area_id = ?", area.id)[0]?.at;
  tx.sql.exec(
    "INSERT INTO work (id, area_id, placed_by, session_id, title, title_by, position, created_at, created_by, version, audience) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    workId,
    area.id,
    // A person named the area: it stays where they put it.
    isMember(p) && args.areaId ? by : null,
    sessionId,
    title,
    title === null ? null : by,
    (first ?? tx.now) - 1,
    tx.now,
    by,
    tx.version(),
    session.audience,
  );
  // The line the work is from: the turn named, or the person's turn that one handed on (the edge read it from the log).
  const named = saidOf(args.said);
  const said = (named ? (edge.said?.origin ?? named) : null) ?? undefined;
  tx.start(sessionId, { firstInput: brief, turnId: (args.turnId as string | undefined) ?? undefined, as: p.kind === "platform" ? undefined : p, attachments: (args.attachments as never[] | undefined) ?? undefined, ...(said ? { said } : {}) });
  tx.sendAccess(sessionId);
  if (area.session_id !== null) tx.sendAccess(area.session_id);
  tx.owe({ group: sessionId, call: "usage.created", body: { sessionId, createdAt: tx.now } });
  // The person who started it has seen it as it is.
  if (isMember(p)) tx.sql.exec("INSERT OR REPLACE INTO seen (member, subject, at, prev_at, version, audience) VALUES (?, ?, ?, NULL, ?, ?)", p.subject, workId, tx.now, tx.version(), areaAudience(p.subject));
  const w = readWork(tx.sql, workId)!;
  const ch = new Changes(tx, by);
  const op = ch.areaOp({ name: "work.start", args: { workId, areaId: area.id, title, ...(said ? { said } : {}) }, sessionId, workId, areaId: area.id, why, audience: w.audience, inverse: { drop: [workId] }, person });
  occurWork(tx, w, "work.started", by, `${workId}:started`);
  return applied({ workId, sessionId, title: title ?? titleFrom(brief), areaId: area.id, op });
};

// ------------------------------------------------------------------ report

const workReport: MutationFn = (tx, p, args) => {
  const w = workFor(tx, p, args.workId);
  if (isRefusal(w)) return w;
  if (!(isWorkSession(p, w) || p.kind === "platform")) return refuse("not_found");
  if (w.ended_at !== null) return refuse("refused", "ended");
  if (w.finished_at !== null) return refuse("refused", "finished");
  const stands = lineOf(args.stands);
  if (stands === null) return refuse("invalid_request", "stands");
  const next = args.next === null || args.next === undefined || args.next === "" ? null : lineOf(args.next);
  if (next === null && typeof args.next === "string" && args.next !== "") return refuse("invalid_request", "next");
  const aim = args.aim === undefined || args.aim === null ? undefined : lineOf(args.aim);
  if (aim === null) return refuse("invalid_request", "aim");
  const soon = (at: number | null): at is number => at !== null && at > tx.now && at <= tx.now + HEAR_NEXT_MAX_MS;
  let hear: number | null = null;
  if (args.hearNextAt !== null && args.hearNextAt !== undefined) {
    hear = instantOf(args.hearNextAt);
    if (!soon(hear)) return refuse("invalid_request", "hearNextAt");
  }
  let wait: { line: string; at?: string; on?: Record<string, string> } | null = null;
  let waitAt: number | null = null;
  if (args.wait !== null && args.wait !== undefined) {
    const given = args.wait as Record<string, unknown>;
    const line = typeof given === "object" ? lineOf(given.line) : null;
    if (line === null) return refuse("invalid_request", "wait");
    const on = given.on as Record<string, unknown> | undefined | null;
    if ((given.at === undefined || given.at === null) && (on === undefined || on === null)) return refuse("invalid_request", "wait");
    wait = { line };
    if (given.at !== undefined && given.at !== null) {
      waitAt = instantOf(given.at);
      if (!soon(waitAt)) return refuse("invalid_request", "wait.at");
      wait.at = new Date(waitAt).toISOString();
    }
    if (on !== undefined && on !== null) {
      if (typeof on !== "object") return refuse("invalid_request", "wait.on");
      // What it waits on must be something this session may see.
      if (typeof on.result === "string") {
        const r = tx.sql.exec<{ session_id: string }>("SELECT session_id FROM result WHERE id = ?", on.result)[0];
        if (!r || reach(tx.sql, p, r.session_id) === "nothing") return refuse("invalid_request", "wait.on");
        if (on.state !== undefined && (typeof on.state !== "string" || on.state.length > 40)) return refuse("invalid_request", "wait.on");
        wait.on = { result: on.result, ...(typeof on.state === "string" ? { state: on.state } : {}) };
      } else if (typeof on.work === "string") {
        const other = readWork(tx.sql, on.work);
        if (!other || other.id === w.id || !(seesWork(tx.sql, p, other) || other.area_id === w.area_id)) return refuse("invalid_request", "wait.on");
        wait.on = { work: other.id };
      } else if (typeof on.ask === "string") {
        const ask = readAsk(tx.sql, on.ask);
        if (!ask || !(ask.work_id === w.id || reach(tx.sql, p, ask.session_id) !== "nothing")) return refuse("invalid_request", "wait.on");
        wait.on = { ask: ask.id };
      } else return refuse("invalid_request", "wait.on");
      // An event may never come: it is looked at again after a week.
      if (waitAt === null) waitAt = tx.now + WAIT_ON_MS;
    }
  }
  tx.sql.exec(
    "UPDATE work SET aim = COALESCE(?, aim), stands = ?, next = ?, hear_next_at = ?, wait_at = ?, wait = ?, state_at = ? WHERE id = ?",
    aim ?? null,
    stands,
    next,
    hear,
    waitAt,
    wait === null ? null : JSON.stringify(wait),
    tx.now,
    w.id,
  );
  tx.stamp("work", w.id);
  const by = byFor(p, args);
  // It has spoken: the product's "it has said nothing" is over.
  const cleared = withdrawAsks(tx, "work_id = ? AND source = 'product' AND cause = 'quiet'", [w.id], "rule:follow");
  occurWork(tx, w, "work.reported", by);
  // The standing as it now is, in the overview's shape: what the tool that reported echoes (`list_work`'s lines).
  return applied({ work: overviewWork(tx.sql, tx.now, readWork(tx.sql, w.id)!), cleared });
};

// ------------------------------------------------------------------ finish, end, reopen

const workFinish: MutationFn = (tx, p, args) => {
  const w = workFor(tx, p, args.workId);
  if (isRefusal(w)) return w;
  if (!(isWorkSession(p, w) || p.kind === "platform")) return refuse("not_found");
  const line = lineOf(args.line);
  if (line === null) return refuse("invalid_request", "line");
  if (w.ended_at !== null) return refuse("refused", "ended");
  if (w.finished_at !== null) return refuse("refused", "finished");
  let result: string | null = null;
  if (args.result !== undefined && args.result !== null) {
    const r = typeof args.result === "string" ? tx.sql.exec<{ id: string }>("SELECT r.id FROM result r JOIN session s ON s.id = r.session_id WHERE r.id = ? AND (s.id = ? OR s.work_id = ?)", args.result, w.session_id, w.id)[0] : undefined;
    if (!r) return refuse("invalid_request", "result");
    result = r.id;
  }
  const open = tx.sql.exec<{ id: string }>("SELECT id FROM ask WHERE work_id = ? AND state = 'open' AND source = 'agent'", w.id);
  if (open.length > 0) return refuse("refused", "open_asks", { asks: open.map((a) => a.id) });
  const by = byFor(p, args);
  const ch = new Changes(tx, by);
  ch.set("work", w.id, { finished_at: tx.now, finish_line: line, finish_result: result, next: null, hear_next_at: null, wait_at: null, wait: null });
  tx.sql.exec("UPDATE work SET state_at = ? WHERE id = ?", tx.now, w.id);
  withdrawAsks(tx, "work_id = ? AND source = 'product'", [w.id], "rule:follow");
  const op = ch.areaOp({ name: "work.finish", args: { workId: w.id, line, result }, sessionId: w.session_id, workId: w.id, areaId: w.area_id, audience: w.audience, person: false });
  occurWork(tx, w, "work.finished", by);
  waitHappened(tx, { work: w.id });
  return applied({ op });
};

/**
 * End a piece of work (`work.end`, and the undo of `work.start`): `ended_at` and `ended_as`, its open
 * asks withdrawn, its helpers closed, what its sessions are doing stopped. The asks are withdrawn
 * through `ch`, so the op's undo opens them again.
 */
export function endWork(tx: Tx, ch: Changes, w: WorkRec, as: "done" | "dropped", line: string | null): void {
  ch.set("work", w.id, { ended_at: tx.now, ended_as: as, hear_next_at: null, wait_at: null, wait: null, ...(line !== null && w.finished_at === null ? { finish_line: line } : {}) });
  withdrawAsks(tx, "work_id = ?", [w.id], ch.by, ch);
  for (const s of tx.sql.exec<never>("SELECT * FROM session WHERE work_id = ? AND id <> ?", w.id, w.session_id)) closeHelper(tx, s);
  const own = readSession(tx.sql, w.session_id);
  if (own) {
    stopTurn(tx, own);
    // Its `archived` follows its work.
    tx.stamp("session", own.id);
  }
  occurWork(tx, w, "work.ended", ch.by);
  waitHappened(tx, { work: w.id });
}

const workEnd: MutationFn = (tx, p, args) => {
  const w = workFor(tx, p, args.workId);
  if (isRefusal(w)) return w;
  // A writer, a rule, or the answerer of an ask that applies it; never an agent itself.
  if (!writesWork(tx.sql, p, w)) return refuse("not_found");
  const as = args.as;
  if (as !== "done" && as !== "dropped") return refuse("invalid_request", "as");
  const line = args.line === undefined || args.line === null || args.line === "" ? null : lineOf(args.line);
  if (line === null && typeof args.line === "string" && args.line !== "") return refuse("invalid_request", "line");
  if (w.ended_at !== null) return refuse("refused", "ended");
  const by = byFor(p, args);
  const ch = new Changes(tx, by);
  endWork(tx, ch, w, as, line);
  const op = ch.areaOp({ name: "work.end", args: { workId: w.id, as, line }, sessionId: w.session_id, workId: w.id, areaId: w.area_id, audience: w.audience, person: isMember(p) });
  return applied({ op });
};

const workReopen: MutationFn = (tx, p, args) => {
  const w = workFor(tx, p, args.workId);
  if (isRefusal(w)) return w;
  if (!writesWork(tx.sql, p, w)) return refuse("not_found");
  if (args.undo !== undefined && args.undo !== null && typeof args.undo !== "boolean") return refuse("invalid_request", "undo");
  if (w.finished_at === null && w.ended_at === null && w.lapsed_at === null) return refuse("refused", "not_closed");
  const onlyEnd = args.undo === true;
  if (onlyEnd && w.ended_at === null && w.lapsed_at === null) return refuse("refused", "not_closed");
  const by = byFor(p, args);
  const ch = new Changes(tx, by);
  const area = readArea(tx.sql, w.area_id);
  // Open work is not left in an archived area: it goes to its owner's default one.
  const home = area && area.archived_at !== null ? defaultArea(tx, area.owner) : null;
  ch.set("work", w.id, {
    ended_at: null,
    ended_as: null,
    lapsed_at: null,
    ...(onlyEnd ? {} : { finished_at: null, finish_line: null, finish_result: null }),
    ...(home ? { area_id: home.id } : {}),
  });
  tx.sql.exec("UPDATE work SET state_at = ? WHERE id = ?", tx.now, w.id);
  if (readSession(tx.sql, w.session_id)) tx.stamp("session", w.session_id);
  const op = ch.areaOp({ name: "work.reopen", args: { workId: w.id, ...(onlyEnd ? { undo: true } : {}) }, sessionId: w.session_id, workId: w.id, areaId: home?.id ?? w.area_id, audience: w.audience, person: isMember(p) });
  occurWork(tx, { ...w, area_id: home?.id ?? w.area_id }, "work.reopened", by);
  return applied({ op, ...(home ? { areaId: home.id } : {}) });
};

// ------------------------------------------------------------------ move, rename, keep

const workMove: MutationFn = (tx, p, args) => {
  const w = workFor(tx, p, args.workId);
  if (isRefusal(w)) return w;
  if (!isAreaId(args.areaId)) return refuse("invalid_request", "areaId");
  const why = args.why === undefined || args.why === null ? null : lineOf(args.why, WHY_MAX);
  if (why === null && args.why !== undefined && args.why !== null) return refuse("invalid_request", "why");
  const from = readArea(tx.sql, w.area_id);
  const to = readArea(tx.sql, args.areaId);
  if (!from) return refuse("not_found");
  // The owner of both areas; the work's own session; the session of the area it is in.
  if (!(ownsArea(p, from) || isWorkSession(p, w) || isAreaSession(p, from))) return refuse("not_found");
  if (!to || to.owner !== from.owner) return refuse("not_found");
  if (to.archived_at !== null) return refuse("refused", "archived");
  if (to.id === from.id) return applied();
  if (p.kind === "agent") {
    if (isPerson(w.placed_by)) return refuse("refused", "user_set");
    // The person has something of it to look at where it is: an open ask, or a result newer than their last look.
    const seen = tx.sql.exec<{ at: number }>("SELECT at FROM seen WHERE member = ? AND subject = ?", from.owner, w.id)[0]?.at ?? 0;
    const marked =
      tx.sql.exec("SELECT 1 FROM ask WHERE work_id = ? AND state = 'open' LIMIT 1", w.id).length > 0 ||
      tx.sql.exec("SELECT 1 FROM result r JOIN session s ON s.id = r.session_id WHERE (s.id = ? OR s.work_id = ?) AND COALESCE(r.state_at, r.created_at, 0) > ? LIMIT 1", w.session_id, w.id, seen).length > 0;
    if (marked) return refuse("refused", "marked");
  }
  const by = byFor(p, args);
  const ch = new Changes(tx, by);
  ch.set("work", w.id, { area_id: to.id, placed_by: isMember(p) ? by : null });
  const op = ch.areaOp({ name: "work.move", args: { workId: w.id, areaId: to.id, from: from.id }, sessionId: w.session_id, workId: w.id, areaId: to.id, why, audience: w.audience, person: isMember(p) });
  occurWork(tx, { ...w, area_id: to.id }, "work.moved", by);
  return applied({ op });
};

const workRename: MutationFn = (tx, p, args) => {
  const w = workFor(tx, p, args.workId);
  if (isRefusal(w)) return w;
  const area = readArea(tx.sql, w.area_id);
  if (!(writesWork(tx.sql, p, w) || isWorkSession(p, w) || isAreaSession(p, area))) return refuse("not_found");
  const title = lineOf(args.title, TITLE_MAX);
  if (title === null) return refuse("invalid_request", "title");
  if (p.kind === "agent" && isPerson(w.title_by)) return refuse("refused", "user_set");
  const by = byFor(p, args);
  const ch = new Changes(tx, by);
  ch.set("work", w.id, { title, title_by: by });
  ch.set("session", w.session_id, { title, title_by: by });
  const op = ch.areaOp({ name: "work.rename", args: { workId: w.id, title }, sessionId: w.session_id, workId: w.id, areaId: w.area_id, audience: w.audience, person: isMember(p) });
  return applied({ op });
};

const workKeep: MutationFn = (tx, p, args) => {
  const w = workFor(tx, p, args.workId);
  if (isRefusal(w)) return w;
  if (!writesWork(tx.sql, p, w)) return refuse("not_found");
  if (typeof args.keep !== "boolean") return refuse("invalid_request", "keep");
  const ch = new Changes(tx, byFor(p, args));
  // Kept work does not lapse, and is not left lapsed.
  ch.set("work", w.id, { keep: args.keep ? 1 : 0, ...(args.keep && w.lapsed_at !== null ? { lapsed_at: null } : {}) });
  const op = ch.areaOp({ name: "work.keep", args: { workId: w.id, keep: args.keep }, sessionId: w.session_id, workId: w.id, areaId: w.area_id, audience: w.audience, person: true });
  return applied({ op });
};

// ------------------------------------------------------------------ decided, reorder

const workDecided: MutationFn = (tx, p, args) => {
  const w = workFor(tx, p, args.workId);
  if (isRefusal(w)) return w;
  if (!(isWorkSession(p, w) || p.kind === "platform")) return refuse("not_found");
  const line = lineOf(args.line);
  if (line === null) return refuse("invalid_request", "line");
  const why = lineOf(args.why, WHY_MAX);
  if (why === null) return refuse("invalid_request", "why");
  if (w.ended_at !== null) return refuse("refused", "ended");
  const ch = new Changes(tx, byFor(p, args));
  // Its undo changes no row: it asks the session about the decision (undo.ts).
  const op = ch.areaOp({ name: "work.decided", args: { workId: w.id, line, why }, sessionId: w.session_id, workId: w.id, areaId: w.area_id, why, audience: w.audience, inverse: { question: { workId: w.id, line } }, person: false });
  return applied({ op });
};

const workReorder: MutationFn = (tx, p, args) => {
  const w = workFor(tx, p, args.workId);
  if (isRefusal(w)) return w;
  const area = readArea(tx.sql, w.area_id);
  if (!area || !ownsArea(p, area)) return refuse("not_found");
  const before = args.before ?? null;
  if (before !== null && !isWorkId(before)) return refuse("invalid_request", "before");
  const order = tx.sql.exec<{ id: string; position: number }>("SELECT id, position FROM work WHERE area_id = ? AND ended_at IS NULL ORDER BY position, id", area.id);
  const ids = order.map((r) => r.id).filter((id) => id !== w.id);
  const at = before === null ? ids.length : ids.indexOf(before as string);
  if (at < 0 || before === w.id) return refuse("not_found");
  ids.splice(at, 0, w.id);
  const was = new Map(order.map((r) => [r.id, r.position]));
  ids.forEach((id, i) => {
    const position = (i + 1) * 1024;
    if (was.get(id) === position) return;
    tx.sql.exec("UPDATE work SET position = ? WHERE id = ?", position, id);
    tx.stamp("work", id);
  });
  return applied();
};

export const WORK_MUTATIONS = {
  "work.start": workStart,
  "work.report": workReport,
  "work.finish": workFinish,
  "work.end": workEnd,
  "work.reopen": workReopen,
  "work.move": workMove,
  "work.rename": workRename,
  "work.keep": workKeep,
  "work.decided": workDecided,
  "work.reorder": workReorder,
} satisfies Partial<Record<MutationName, MutationFn>>;
