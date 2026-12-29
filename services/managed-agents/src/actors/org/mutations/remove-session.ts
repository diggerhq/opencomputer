// Removing a session and every row that names it.

import { owed } from "../../../durable/outbox.js";
import { leaveRoutes } from "../actor.js";
import { removeForSession } from "../attachments.js";
import { trackLeft } from "../legacy-projection.js";
import type { SessionRec } from "../records.js";
import { forgetLinks } from "../links.js";
import { forgetThing } from "../page.js";
import { endRun } from "../schedule-result.js";
import type { RunRec } from "../schedule-rows.js";
import type { Tx } from "../tx.js";

/**
 * Remove a session and every row that names it (spec 39, `thread.delete`): its results and
 * their reviews, proposals on it, read marks, ops, its surfaces; stop its runner and destroy its log, as owed
 * calls.
 */
export function removeSession(tx: Tx, s: SessionRec): void {
  for (const r of tx.sql.exec<{ id: string }>("SELECT id FROM result WHERE session_id = ?", s.id)) {
    tx.sql.exec("DELETE FROM review WHERE result_id = ?", r.id);
    tx.remove("result", r.id);
    forgetThing(tx, r.id);
  }
  for (const r of tx.sql.exec<{ id: string }>("SELECT id FROM proposal WHERE target = ?", s.id)) tx.remove("proposal", r.id);
  // A run under way whose thread goes is over; the runs there were keep their rows, and say no thread.
  for (const r of tx.sql.exec<RunRec>("SELECT * FROM schedule_run WHERE run_session = ? AND status IN ('pending', 'running')", s.id)) {
    endRun(tx, r, "failed", { code: "deleted", message: "Its thread was deleted." });
    owed.drop(tx.sql, { key: `run:${r.id}` });
  }
  tx.sql.exec("UPDATE schedule_run SET run_session = NULL WHERE run_session = ?", s.id);
  for (const r of tx.sql.exec<{ id: string }>("SELECT id FROM schedule WHERE session_id = ?", s.id)) {
    for (const kept of tx.sql.exec<{ id: string }>("UPDATE session SET run_of = NULL WHERE run_of IN (SELECT id FROM schedule_run WHERE schedule_id = ?) RETURNING id", r.id)) tx.stamp("session", kept.id);
    tx.sql.exec("DELETE FROM schedule_run WHERE schedule_id = ?", r.id);
    tx.remove("schedule", r.id);
  }
  leaveRoutes(tx, s.id);
  forgetLinks(tx, s.id);
  for (const r of tx.sql.exec<{ id: string }>("SELECT id FROM op WHERE session_id = ?", s.id)) tx.remove("op", r.id);
  // What it asked a bot's owner for stays asked: the row says whose connection a yes gives (asks.ts `toGive`).
  tx.sql.exec("DELETE FROM bot_ask WHERE need_id IN (SELECT id FROM need WHERE session_id = ?)", s.id);
  for (const r of tx.sql.exec<{ id: string }>("SELECT id FROM need WHERE session_id = ?", s.id)) tx.remove("need", r.id);
  for (const r of tx.sql.exec<{ id: string }>("SELECT id FROM note WHERE session_id = ?", s.id)) tx.remove("note", r.id);
  for (const r of tx.sql.exec<{ id: string }>("SELECT id FROM arrangement WHERE session_id = ?", s.id)) tx.remove("arrangement", r.id);
  for (const r of tx.sql.exec<{ id: string }>("SELECT id FROM highlight WHERE session_id = ?", s.id)) tx.remove("highlight", r.id);
  for (const r of tx.sql.exec<{ member: string }>("SELECT member FROM read WHERE session_id = ?", s.id)) tx.remove("read", r.member, s.id);
  // The Doc it owns as a top-level thread, and its revisions.
  for (const r of tx.sql.exec<{ track_id: string }>("SELECT track_id FROM doc WHERE session_id = ?", s.id)) {
    tx.sql.exec("DELETE FROM doc_rev WHERE track_id = ?", r.track_id);
    tx.remove("doc", s.id);
  }
  // Its part of a bot's feed, and a bot's whole feed with the bot (design 028 3.2). The numbers are not given again.
  // Of a published bot, whose readers' cursors name events, the places stay (bot-feed.ts `placeOf`).
  if (s.subject !== null) tx.sql.exec("INSERT OR REPLACE INTO bot_event_gone (key, bot, n) SELECT key, bot, n FROM bot_event WHERE session_id = ?", s.id);
  tx.sql.exec("DELETE FROM bot_event WHERE session_id = ? OR bot = ?", s.id, s.id);
  tx.sql.exec("DELETE FROM bot_use WHERE bot = ?", s.id);
  tx.remove("session", s.id);
  tx.sql.exec("DELETE FROM surface WHERE session_id = ?", s.id);
  owed.drop(tx.sql, { key: `surfaces:host:${s.id}` });
  if (s.was_track !== null) trackLeft(tx.sql, () => tx.version(), tx.now, s.was_track, s.audience);
  owed.drop(tx.sql, { key: `access:log:${s.id}` });
  owed.drop(tx.sql, { key: `access:host:${s.id}` });
  owed.drop(tx.sql, { key: `start:${s.id}` });
  tx.stop(s.id, s.machine);
  tx.destroy(s.id);
  // Its Slack thread's writer goes with it. Also for one with no Slack thread that Org knows of: an announcement may be out.
  tx.owe({ group: `gone:${s.id}`, call: "Slack.sessionGone", body: { sessionId: s.id }, schedule: { every: 60_000 } });
  // Its attachments go with it: the objects as one owed call (work 126).
  removeForSession(tx.sql, tx.now, s.id);
}
