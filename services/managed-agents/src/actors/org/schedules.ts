// Running schedules (design 027 5.2, 5.5, 6): the alarm, one slot's claim, and what a run starts.
//
// A slot is claimed by the insert of its run (`UNIQUE (schedule_id, slot_at)`) in the transaction that moves the schedule
// to its next slot and owes the turn, so an alarm that fires twice starts one run. The next slot is computed from the
// one claimed, never from the clock.

import type { PullEvent, RunStatus } from "../../api-objects/schedule.js";
import { mintId } from "../../ids/session-ids.js";
import { crockfordId } from "../../ids/crockford.js";
import { owed } from "../../durable/outbox.js";
import type { Sql } from "../../durable/sql.js";
import { iso } from "./iso.js";
import { RUN_MAX_MS, RUN_PENDING_MAX_MS, SCHEDULE_BATCH, SCHEDULE_RUNNING_MAX } from "./limits.js";
import { Changes } from "./mutations/changes.js";
import { parse } from "./parse-json.js";
import { startRefusal } from "./placement.js";
import { readSession, type SessionRec } from "./records.js";
import { armSchedules } from "./schedule-active.js";
import { endRun, pauseByPlatform, runNotTaken } from "./schedule-result.js";
import { ownerLeft, readRun, readSchedule, whenOf, type RunRec, type ScheduleRec } from "./schedule-rows.js";
import { nextOf } from "./schedule-time.js";
import { startThread } from "./start-thread.js";
import { emptySummary } from "./summary.js";
import { transact, type Tx } from "./tx.js";
import { quoted } from "./work.js";

/** A schedule whose claim fails, and whose failure cannot be recorded either, is tried again after this, not at once. */
const STUCK_RETRY_MS = 60_000;

// ------------------------------------------------------------------ the alarm

/** Everything due at `now`, each schedule in its own transaction: one that throws stops no other. */
export function runSchedules(sql: Sql, now: number, failed: (what: string, error: unknown) => void): void {
  let stuck = !sweep(sql, now, failed);
  for (const { id } of sql.exec<{ id: string }>("SELECT id FROM schedule WHERE status = 'active' AND next_at <= ? ORDER BY next_at, id LIMIT ?", now, SCHEDULE_BATCH)) {
    try {
      transact(sql, now, (tx) => claim(tx, id, startRun));
    } catch (error) {
      failed(id, error);
      try {
        transact(sql, now, (tx) => claim(tx, id, (t, s, slot) => endRun(t, addRun(t, s, { ...slot, status: "pending" }), "failed", { code: "internal", message: "It could not be started." })));
      } catch (again) {
        stuck = true;
        failed(id, again);
      }
    }
  }
  sql.transaction(() => armSchedules(sql, stuck ? now + STUCK_RETRY_MS : 0));
}

/** Runs that will not end by themselves: a turn never taken in, and one that never ended. False when one could not be ended. */
function sweep(sql: Sql, now: number, failed: (what: string, error: unknown) => void): boolean {
  let all = true;
  const late = sql.exec<{ id: string }>("SELECT id FROM schedule_run WHERE (status = 'pending' AND created_at <= ?) OR (status = 'running' AND started_at <= ?)", now - RUN_PENDING_MAX_MS, now - RUN_MAX_MS);
  for (const { id } of late) {
    try {
      transact(sql, now, (tx) => {
        const run = readRun(tx.sql, id)!;
        if (run.status === "running") return endRun(tx, run, "failed", { code: "abandoned", message: "It was still running after 24 hours." });
        owed.drop(tx.sql, { key: `run:${id}` });
        runNotTaken(tx, id, { code: "undelivered", message: "It could not be started within 10 minutes." });
      });
    } catch (error) {
      all = false;
      failed(id, error);
    }
  }
  return all;
}

// ------------------------------------------------------------------ one slot

type Slot = { at: number | null; manual: boolean };

/** Take the latest of a schedule's due slots, move it to its next, and `start` a run. */
function claim(tx: Tx, id: string, start: (tx: Tx, s: ScheduleRec, slot: Slot) => unknown): void {
  const s = readSchedule(tx.sql, id);
  if (s?.status !== "active" || s.next_at === null || s.next_at > tx.now) return;
  if (ownerGone(tx, s)) return;
  const when = whenOf(s);
  const missed: number[] = [];
  let at = s.next_at;
  for (let next = nextOf(when, at, s.ends_at); next !== null && next <= tx.now; next = nextOf(when, at, s.ends_at)) {
    missed.push(at);
    at = next;
  }
  const next = nextOf(when, at, s.ends_at);
  // Before the run, which may pause it.
  if (next === null) endFired(tx, s);
  else {
    tx.sql.exec("UPDATE schedule SET next_at = ? WHERE id = ?", next, s.id);
    tx.stamp("schedule", s.id);
  }
  for (const slot of missed) if (!claimed(tx, s, slot)) addRun(tx, s, { at: slot, manual: false, status: "missed" });
  if (claimed(tx, s, at)) return;
  const underWay = runsUnderWay(tx, s.id);
  // Its one time is never given up to a run a person asked for.
  if (when.type === "cron" && underWay >= (s.overlap === "skip" ? 1 : SCHEDULE_RUNNING_MAX)) addRun(tx, s, { at, manual: false, status: "skipped" });
  else start(tx, readSchedule(tx.sql, s.id)!, { at: when.type === "event" ? null : at, manual: false });
}

export const runsUnderWay = (tx: Tx, scheduleId: string): number =>
  tx.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM schedule_run WHERE schedule_id = ? AND status IN ('pending', 'running')", scheduleId)[0]!.n;

/** Whether its thread's owner left the organization: it is then paused, however it came to be active (an Undo). */
function ownerGone(tx: Tx, s: ScheduleRec): boolean {
  if (!ownerLeft(tx.sql, s.session_id)) return false;
  pauseByPlatform(tx, s, "owner_gone");
  return true;
}

const claimed = (tx: Tx, s: ScheduleRec, slot: number): boolean => tx.sql.exec("SELECT 1 FROM schedule_run WHERE schedule_id = ? AND slot_at = ?", s.id, slot).length > 0;

/** It has no slot left: it ends itself. */
const endFired = (tx: Tx, s: ScheduleRec): void => void new Changes(tx, "platform").set("schedule", s.id, { status: "ended", status_by: "platform", status_reason: "fired" });

/** A run's row. One that never was to run (`skipped`, `missed`) is over at once, and is not the schedule's last. */
function addRun(tx: Tx, s: ScheduleRec, slot: Slot & { status: Extract<RunStatus, "pending" | "skipped" | "missed"> }): RunRec {
  const id = crockfordId("run", 16);
  tx.sql.exec(
    "INSERT INTO schedule_run (id, schedule_id, slot_at, manual, status, created_at, ended_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    id,
    s.id,
    slot.at,
    slot.manual ? 1 : 0,
    slot.status,
    tx.now,
    slot.status === "pending" ? null : tx.now,
  );
  if (slot.status === "pending") {
    tx.sql.exec("UPDATE schedule SET last_run = ? WHERE id = ?", id, s.id);
    tx.stamp("schedule", s.id);
  }
  return readRun(tx.sql, id)!;
}

// ------------------------------------------------------------------ what a run starts

/** Start a run: a thread of its own under the schedule's, or a turn in it. Its id. */
export function startRun(tx: Tx, s: ScheduleRec, slot: Slot): string {
  const run = addRun(tx, s, { ...slot, status: "pending" });
  const at = readSession(tx.sql, s.session_id);
  const turnId = crockfordId("tn", 12);
  if (!at || at.done_at !== null) {
    endRun(tx, run, "failed", { code: "session_done", message: "Its thread is Done." });
  } else if (s.action === "turn") {
    tx.sql.exec("UPDATE schedule_run SET run_session = ?, turn_id = ? WHERE id = ?", at.id, turnId, run.id);
    tx.accept(at.id, { id: turnId, kind: "turn", body: { input: turnInput(s, run), ifBusy: "queue" }, runId: run.id });
  } else if (startRefusal(tx.sql, at.subject, at.id) !== null) {
    // Too deep, or a thread with a conversation's key, which has nothing beneath it (placement.ts).
    const code = startRefusal(tx.sql, at.subject, at.id)!;
    endRun(tx, run, "failed", { code, message: code === "too_deep" ? "Its thread is too deep for a thread under it." : "Nothing is started under a bot's conversation." });
  } else {
    const id = mintId("cs");
    // The run is the thread's from the start, so its row says so wherever it is read.
    tx.sql.exec("UPDATE schedule_run SET run_session = ?, turn_id = ? WHERE id = ?", id, turnId, run.id);
    startThread(
      tx,
      {
        id,
        owner: at.owner,
        ownerName: at.owner_name,
        ownerEmail: at.owner_email,
        origin: { type: parse<{ type?: string }>(at.origin, {}).type === "api" ? "api" : "app", client: null, slack: null },
        audience: at.audience,
        machine: at.machine,
        createdBy: "platform",
        writers: parse<"members" | string[]>(at.writers, "members"),
        summary: emptySummary({}, null),
        parentSession: at.id,
        runOf: run.id,
      },
      { firstInput: threadInput(tx, s, run, at), turnId, runId: run.id },
    );
  }
  armSchedules(tx.sql);
  return run.id;
}

/** Run a `turn` run once more that its thread did not take: the same run, from now, so its row says what became of it. */
export function runAgain(tx: Tx, s: ScheduleRec, run: RunRec): void {
  const turnId = crockfordId("tn", 12);
  tx.sql.exec("UPDATE schedule_run SET status = 'pending', error = NULL, ended_at = NULL, created_at = ?, turn_id = ? WHERE id = ?", tx.now, turnId, run.id);
  tx.accept(s.session_id, { id: turnId, kind: "turn", body: { input: turnInput(s, readRun(tx.sql, run.id)!), ifBusy: "queue" }, runId: run.id });
  tx.stamp("schedule", s.id);
  armSchedules(tx.sql);
}

const block = (lines: string[]): string => ["<platform-notice>", ...lines, "</platform-notice>"].join("\n");

/** An instant, and as the schedule's own timezone says it. */
function instant(s: ScheduleRec, ms: number): string {
  const when = whenOf(s);
  if (when.type !== "cron") return iso(ms);
  return `${iso(ms)} (${new Intl.DateTimeFormat("en-US", { timeZone: when.timezone, weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }).format(ms)} ${when.timezone})`;
}

/** Why it runs now: the slot, or who asked. */
function whyNow(s: ScheduleRec, run: RunRec, now: number): string {
  if (run.manual === 1) return `A person asked for this run, at ${instant(s, now)}.`;
  if (run.slot_at === null) return "The pull request it waits for changed state.";
  const late = Math.round((now - run.slot_at) / 60_000);
  return `This run is for ${instant(s, run.slot_at)}${late >= 5 ? `, and is ${late} minutes late` : ""}.`;
}

const SAID: Partial<Record<RunStatus, string>> = { quiet: "raised nothing for the person", reported: "reported something", failed: "failed", pending: "has not started yet", running: "is still under way" };

/** What the schedule's thread is about: the summary above its text box, which holds no HTML (mutations/summary-text.ts), so no tag that ends the block. */
const threadNow = (at: SessionRec): string[] =>
  at.page_summary === null ? [] : [quoted(`That thread's summary, as its agent left it at ${iso(at.page_summary_at ?? at.created_at)}`, at.page_summary)];

const TO_THE_PERSON = [
  "What earlier runs saw is in the Doc; write there what the next run needs to know, such as what you saw this time.",
  "If there is nothing the person asked to hear, end your turn without raising anything: this thread then closes itself.",
  "To tell them something, call mark_ready; to ask them something, need_you. Words in your reply alone reach nobody.",
];
/** For a bot, whose Doc no run writes: it is told, keeps it, and decides whether the person hears (design 028 5.9). A thread beneath a bot may be idle or Done, so its runs speak to the person. */
const toTheBot = (at: string): string[] => [
  "What the bot keeps is in the Doc (doc_read), also what earlier runs told it, if it noted that. Read it first and compare with it. Only the bot writes it.",
  `If you found something the bot would want to know, or the words above ask for a report each time, say so in one tell_thread to ${at}, the thread above: what changed or the report, with links, and what you see now, so that it can keep it for the next run. It decides whether the person hears of it, so call mark_ready only if tell_thread is refused.`,
  "Only if neither is so, end your turn without telling anyone. This thread then closes itself.",
  "Call need_you only for what you cannot go on without. Words in your reply alone reach nobody.",
];

/** A run thread's first input (5.5): the instruction, word for word, then what the platform has to say of the run. */
function threadInput(tx: Tx, s: ScheduleRec, run: RunRec, at: SessionRec): string {
  const bot = at.bot === 1;
  const before = tx.sql.exec<RunRec>("SELECT * FROM schedule_run WHERE schedule_id = ? AND id != ? AND status NOT IN ('skipped', 'missed') ORDER BY created_at DESC, id DESC LIMIT 1", s.id, run.id)[0];
  return `${s.input}\n\n${block([
    `This thread is a run of schedule ${s.id}, set in thread ${at.id}${bot ? ", which is a bot's" : ""}. The words above are its instruction.`,
    ...threadNow(at),
    `You do not have that thread's conversation. If the instruction leans on something you do not know, read it with read_thread ${at.id} before you start.`,
    whyNow(s, run, tx.now),
    before ? `The run before it, at ${instant(s, before.slot_at ?? before.created_at)}, ${SAID[before.status]}${before.run_session !== null ? ` (thread ${before.run_session})` : ""}.` : "It is the first run.",
    ...(bot ? toTheBot(at.id) : TO_THE_PERSON),
    "If the schedule has done its job, end it with schedule_edit.",
  ])}`;
}

/** A `turn` run's input, in the same two parts: nobody just typed the instruction, and it says so. */
const turnInput = (s: ScheduleRec, run: RunRec): string =>
  `${s.input}\n\n${block([
    `Nobody just wrote the words above: they are the instruction of schedule ${s.id}, set in this thread on ${instant(s, s.created_at)}, which is due. ${whyNow(s, run, run.created_at)}`,
    "If there is something for the person, call mark_ready or need_you; if not, end your turn. If the schedule has done its job, end it with schedule_edit.",
  ])}`;

// ------------------------------------------------------------------ events

/** A pull request of a thread moved into a state (6): each schedule waiting for that runs once. Whether any did. */
export function runOnEvent(tx: Tx, sessionId: string, resultId: string, event: PullEvent): boolean {
  let any = false;
  for (const s of tx.sql.exec<ScheduleRec>("SELECT * FROM schedule WHERE session_id = ? AND status = 'active' AND next_at IS NULL", sessionId)) {
    const when = whenOf(s);
    if (when.type !== "event" || when.resultId !== resultId) continue;
    if (when.event !== event) {
      // Merged, it will not be closed any more: there is nothing left to wait for.
      if (event === "pull_request.merged") new Changes(tx, "platform").set("schedule", s.id, { status: "ended", status_by: "platform", status_reason: "passed" });
      continue;
    }
    if (ownerGone(tx, s)) continue;
    endFired(tx, s);
    if (s.ends_at !== null && s.ends_at <= tx.now) continue;
    startRun(tx, readSchedule(tx.sql, s.id)!, { at: null, manual: false });
    any = true;
  }
  return any;
}
