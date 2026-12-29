// `schedule.set`, `schedule.change`, `schedule.end`, `schedule.fire` (design 027 5.6, 8). What follows from a changed
// status or trigger is `scheduleChanged`'s (schedule-active.ts), which `Changes` calls.

import type { Principal } from "../../../auth/principal.js";
import type { ScheduleWhen } from "../../../api-objects/schedule.js";
import { cronProblem } from "../../../cron.js";
import { crockfordId } from "../../../ids/crockford.js";
import { iso } from "../iso.js";
import { OWNER_SCHEDULES_MAX, SCHEDULE_RUNNING_MAX, SCHEDULES_MAX } from "../limits.js";
import { fullRefusal } from "../placement.js";
import { ownerLeft, readRun, readSchedule, runObject, scheduleObject, whenOf, type ScheduleRec } from "../schedule-rows.js";
import { nextOf, tooFrequent } from "../schedule-time.js";
import { runsUnderWay, startRun } from "../schedules.js";
import { readSession, type SessionRec } from "../records.js";
import { selfOf } from "../conversations.js";
import type { Tx } from "../tx.js";
import { isOwnSession, writesSession } from "../who-may.js";
import { byFor, isStr } from "./args.js";
import { Changes, type Values } from "./changes.js";
import { applied, refuse, type MutationFn, type MutationRefusal } from "./outcome.js";
import type { MutationName } from "./table.js";
import { isRefusal, threadOf } from "./thread.js";

export const INPUT_MAX = 10_000;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
/** An instant with its offset, in milliseconds; null for anything else. */
const instantOf = (v: unknown): number | null => (typeof v === "string" && INSTANT.test(v) && Number.isFinite(Date.parse(v)) ? Date.parse(v) : null);

/** A trigger as stored, or what is wrong with it. */
function whenFrom(tx: Tx, sid: string, v: unknown): ScheduleWhen | MutationRefusal {
  const w = (typeof v === "object" && v !== null ? v : {}) as Record<string, unknown>;
  if (w.type === "at") {
    const at = instantOf(w.at);
    return at === null || at <= tx.now ? refuse("invalid_request", "when.at") : { type: "at", at: iso(at) };
  }
  if (w.type === "cron") {
    if (typeof w.cron !== "string" || typeof w.timezone !== "string") return refuse("invalid_request", typeof w.cron !== "string" ? "when.cron" : "when.timezone");
    const cron = w.cron.trim().replace(/\s+/g, " ");
    const problem = cronProblem(cron, w.timezone);
    if (problem) return refuse("invalid_request", `when.${problem}`);
    const when: ScheduleWhen = { type: "cron", cron, timezone: w.timezone };
    return tooFrequent(when, tx.now) ? refuse("refused", "too_frequent") : when;
  }
  if (w.type === "event") {
    if (w.event !== "pull_request.merged" && w.event !== "pull_request.closed") return refuse("invalid_request", "when.event");
    const pr = typeof w.resultId === "string" && tx.sql.exec<{ state: string | null }>("SELECT state FROM result WHERE id = ? AND session_id = ? AND kind = 'pr'", w.resultId, sid)[0];
    // One merged or closed already will not be again.
    if (!pr || pr.state === "merged" || pr.state === "closed") return refuse("invalid_request", "when.resultId");
    return { type: "event", event: w.event, resultId: w.resultId as string };
  }
  return refuse("invalid_request", "when.type");
}

/** The columns the given arguments set, each checked; an absent one is left out. */
function definition(tx: Tx, sid: string, args: Record<string, unknown>): Values | MutationRefusal {
  const out: Values = {};
  if (args.when !== undefined) {
    const when = whenFrom(tx, sid, args.when);
    if (isRefusal(when)) return when;
    out.when_json = JSON.stringify(when);
  }
  if (args.input !== undefined) {
    if (!isStr(args.input, INPUT_MAX) || args.input.trim() === "") return refuse("invalid_request", "input");
    out.input = args.input;
  }
  if (args.action !== undefined) {
    const type = (args.action as { type?: unknown } | null)?.type;
    if (type !== "session" && type !== "turn") return refuse("invalid_request", "action");
    // Too deep for a thread under it, or one with a conversation's key, which has nothing beneath it (placement.ts).
    const at = type === "session" ? readSession(tx.sql, sid) : null;
    const no = at && fullRefusal(tx.sql, at);
    if (no) return refuse("refused", no);
    out.action = type;
  }
  if (args.overlap !== undefined) {
    if (args.overlap !== "skip" && args.overlap !== "allow") return refuse("invalid_request", "overlap");
    out.overlap = args.overlap;
  }
  if (args.endsAt !== undefined) {
    const at = args.endsAt === null ? null : instantOf(args.endsAt);
    if (args.endsAt !== null && (at === null || at <= tx.now)) return refuse("invalid_request", "endsAt");
    out.ends_at = at;
  }
  return out;
}

/** 5.6: who may set a schedule on a thread, and change or run what is there: whoever may write to it, and its own agent, unless it is a run. */
function maySchedule(tx: Tx, p: Principal, s: SessionRec): MutationRefusal | null {
  if (s.role === "actor") return refuse("not_found");
  if (writesSession(tx.sql, p, s)) return null;
  if (!ownOrConversation(tx, p, s)) return refuse("not_found");
  return s.run_of === null ? null : refuse("refused", "in_run");
}

/** Whether `p` is the thread's own agent, or that of a conversation of it: a conversation's schedules are its bot's (design 028 5.1). */
function ownOrConversation(tx: Tx, p: Principal, s: SessionRec): boolean {
  if (isOwnSession(p, s.id)) return true;
  const own = p.kind === "agent" && p.session ? readSession(tx.sql, p.session) : null;
  return own !== null && selfOf(tx.sql, own)?.id === s.id;
}

/** The thread a schedule asked of `s` is on: a conversation's is set on its bot, within the bot's ten. */
const scheduled = (tx: Tx, s: SessionRec): SessionRec => selfOf(tx.sql, s) ?? s;

type Found = { s: SessionRec; l: ScheduleRec };

/** The schedule `scheduleId` of the thread `sid`, if `p` may see that. */
function scheduleOf(tx: Tx, p: Principal, args: Record<string, unknown>): Found | MutationRefusal {
  const t = threadOf(tx, p, args.sid);
  if (isRefusal(t)) return t;
  const l = typeof args.scheduleId === "string" ? readSchedule(tx.sql, args.scheduleId) : null;
  const s = scheduled(tx, t.s);
  return l?.session_id === s.id ? { s, l } : refuse("not_found", "schedule");
}

/** Whether an agent may pause or end it, whoever set it: on its own thread, or as a run of it. */
function mayStop(tx: Tx, p: Principal, { s, l }: Found): boolean {
  if (p.kind !== "agent" || !p.session) return false;
  if (ownOrConversation(tx, p, s)) return true;
  return tx.sql.exec("SELECT 1 FROM session r JOIN schedule_run q ON q.id = r.run_of WHERE r.id = ? AND q.schedule_id = ?", p.session, l.id).length > 0;
}

const byPerson = (by: string | null): boolean => by?.startsWith("user:") === true;

/** Whether its thread, or its owner across theirs, has more schedules that have not ended than there may be. Asked with the new one written: a refusal unwrites it. */
export function overLimit(tx: Tx, s: SessionRec): MutationRefusal | null {
  const live = (where: string, key: string): number => tx.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM schedule l JOIN session s ON s.id = l.session_id WHERE l.status != 'ended' AND ${where} = ?`, key)[0]!.n;
  if (live("s.id", s.id) > SCHEDULES_MAX) return refuse("refused", "schedule_limit", { limit: SCHEDULES_MAX });
  if (live("s.owner", s.owner) > OWNER_SCHEDULES_MAX) return refuse("refused", "schedule_limit", { limit: OWNER_SCHEDULES_MAX });
  return null;
}

const scheduleSet: MutationFn = (tx, p, args) => {
  const t = threadOf(tx, p, args.sid);
  if (isRefusal(t)) return t;
  const s = scheduled(tx, t.s);
  const no = maySchedule(tx, p, s);
  if (no) return no;
  if (s.done_at !== null) return refuse("refused", "done");
  if (ownerLeft(tx.sql, s.id)) return refuse("forbidden", "owner_gone");
  for (const field of ["when", "input", "action"]) if (args[field] === undefined) return refuse("invalid_request", field);
  const def = definition(tx, s.id, args);
  if (isRefusal(def)) return def;

  const by = byFor(p, args);
  const id = crockfordId("sch", 16);
  const at = tx.anchorFor(s.id);
  // Paused until its definition is written, so that it becomes active the one way there is.
  tx.sql.exec(
    `INSERT INTO schedule (id, session_id, when_json, action, input, status, user_set, created_by, at_seq, at_call, turn_id, created_at, updated_at, version, audience)
     VALUES (?, ?, '{}', 'turn', '', 'paused', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    s.id,
    byPerson(by) ? 1 : 0,
    by,
    at.seq,
    at.call,
    at.turn,
    tx.now,
    tx.now,
    tx.version(),
    s.audience,
  );
  new Changes(tx, by).set("schedule", id, { ...def, status: "active" });
  const made = readSchedule(tx.sql, id)!;
  // An end before its first time, or an expression that names none (30 February), leaves it nothing to do.
  if (made.status === "ended") return refuse("invalid_request", made.ends_at === null ? "when.cron" : "endsAt");
  const limit = overLimit(tx, s);
  if (limit) return limit;
  const rk = `schedule:${id}`;
  tx.op({
    by,
    name: "schedule.set",
    args: { sid: s.id, scheduleId: id, when: args.when, input: made.input, action: { type: made.action } },
    fields: { rows: { [rk]: { status: "active", status_by: null, status_reason: null } } },
    // Its Undo ends it: a schedule is not unmade.
    inverse: { rows: { [rk]: { status: "ended", status_by: by, status_reason: "undone" } } },
    sessionId: s.id,
    audience: s.audience,
  });
  return applied(scheduleObject(tx.sql, made));
};

export const scheduleChange: MutationFn = (tx, p, args) => {
  const found = scheduleOf(tx, p, args);
  if (isRefusal(found)) return found;
  const { s, l } = found;
  const { status } = args;
  if (status !== undefined && status !== "active" && status !== "paused") return refuse("invalid_request", "status");
  const fields = ["when", "input", "action", "overlap", "endsAt"].filter((f) => args[f] !== undefined);
  if (fields.length === 0 && status === undefined) return refuse("invalid_request", "nothing_to_change");
  const no = maySchedule(tx, p, s);
  if (no && !(fields.length === 0 && status === "paused" && mayStop(tx, p, found))) return no;
  if (l.status === "ended") return refuse("refused", "ended");
  if (p.kind === "agent" && ((fields.length > 0 && l.user_set === 1) || (status === "active" && l.status === "paused" && byPerson(l.status_by)))) return refuse("refused", "user_set");
  if (status === "active" && s.done_at !== null) return refuse("refused", "done");
  if (status === "active" && ownerLeft(tx.sql, s.id)) return refuse("forbidden", "owner_gone");
  const def = definition(tx, s.id, args);
  if (isRefusal(def)) return def;
  if (def.when_json !== undefined || def.ends_at !== undefined) {
    const when = whenOf({ when_json: (def.when_json as string | undefined) ?? l.when_json });
    const ends = def.ends_at === undefined ? l.ends_at : (def.ends_at as number | null);
    // Told, not taken and ended for it.
    if (when.type !== "event" && nextOf(when, tx.now, ends) === null) return refuse("invalid_request", ends === null ? "when.cron" : "endsAt");
  }

  const by = byFor(p, args);
  const values: Values = { ...def };
  if (fields.length > 0 && byPerson(by)) values.user_set = 1;
  if (status !== undefined && status !== l.status) Object.assign(values, { status, status_by: status === "paused" ? by : null, status_reason: null });
  if (Object.keys(values).length === 0) return applied(scheduleObject(tx.sql, l));
  const ch = new Changes(tx, by);
  ch.set("schedule", l.id, values);
  ch.op({ name: "schedule.change", args: { sid: s.id, scheduleId: l.id, ...Object.fromEntries([...fields, "status"].filter((f) => args[f] !== undefined).map((f) => [f, args[f]])) }, sessionId: s.id, audience: s.audience });
  return applied(scheduleObject(tx.sql, readSchedule(tx.sql, l.id)!));
};

export const scheduleEnd: MutationFn = (tx, p, args) => {
  const found = scheduleOf(tx, p, args);
  if (isRefusal(found)) return found;
  const { s, l } = found;
  const no = maySchedule(tx, p, s);
  if (no && !mayStop(tx, p, found)) return no;
  if (l.status === "ended") return applied(scheduleObject(tx.sql, l));
  const ch = new Changes(tx, byFor(p, args));
  ch.set("schedule", l.id, { status: "ended", status_by: ch.by, status_reason: null });
  ch.op({ name: "schedule.end", args: { sid: s.id, scheduleId: l.id }, sessionId: s.id, audience: s.audience });
  return applied(scheduleObject(tx.sql, readSchedule(tx.sql, l.id)!));
};

/** Run now: beside its slots, whether or not one is under way, and also while it is paused, but by an agent not when a person paused it. */
const scheduleFire: MutationFn = (tx, p, args) => {
  const found = scheduleOf(tx, p, args);
  if (isRefusal(found)) return found;
  const { s, l } = found;
  const no = maySchedule(tx, p, s);
  if (no) return no;
  if (s.done_at !== null) return refuse("refused", "done");
  if (l.status === "ended") return refuse("refused", "ended");
  if (ownerLeft(tx.sql, s.id)) return refuse("forbidden", "owner_gone");
  if (p.kind === "agent" && l.status === "paused" && byPerson(l.status_by)) return refuse("refused", "user_set");
  if (runsUnderWay(tx, l.id) >= SCHEDULE_RUNNING_MAX) return refuse("refused", "too_many_runs", { limit: SCHEDULE_RUNNING_MAX });
  const by = byFor(p, args);
  const runId = startRun(tx, l, { at: null, manual: true });
  tx.op({ by, name: "schedule.fire", args: { sid: s.id, scheduleId: l.id, runId }, fields: { rows: {} }, inverse: null, sessionId: s.id, audience: s.audience });
  return applied(runObject(readRun(tx.sql, runId)!, l));
};

export const SCHEDULE_MUTATIONS = {
  "schedule.set": scheduleSet,
  "schedule.change": scheduleChange,
  "schedule.end": scheduleEnd,
  "schedule.fire": scheduleFire,
} satisfies Partial<Record<MutationName, MutationFn>>;
