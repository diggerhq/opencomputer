// A store in the shape of before step 6 (areas and work), with at least one row for each rule of
// the mapping in work 171, section 4.2. Written as plain SQL over the tables of
// pre-areas-steps.ts, so it does not move when the code that writes those tables does. Each row's
// comment names the rule it is there for; test/org-migrate-areas.test.ts asserts what each becomes.

import type { Sql } from "../../src/durable/sql.js";

export const A = "usr_a";
export const B = "usr_b";
/** A Slack-linked subject as an owner (rule 14). */
export const S = "slack:T1:U1";
const DAY = 24 * 60 * 60 * 1000;

interface SessionSeed {
  owner?: string;
  role?: "track" | "start" | null;
  title?: string | null;
  titleBy?: string | null;
  audience?: string;
  blocked?: boolean;
  /** Days before `now` it was made; its last activity, when not given, is then. */
  age?: number;
  /** Days before `now` of its last activity. */
  active?: number;
  /** The summary's `lastTurn.status`; `none` for a session nothing was said to. Default `completed`. */
  turn?: "completed" | "failed" | "none";
  agentSeq?: number;
  /** An open harness ask in the summary. */
  ask?: boolean;
}
interface PlaceSeed {
  track?: string | null;
  position?: number;
  placedBy?: string;
  parent?: string | null;
  doneAt?: number | null;
  outcome?: string | null;
  keep?: boolean;
  broughtBackAt?: number | null;
  earlierAt?: number | null;
  readySeq?: number | null;
  readyWhat?: string | null;
  readyResult?: string | null;
  attention?: string | null;
}

/** Fill a store that the five steps made. `now` is the instant the migration will run at. */
export function seedAreas(sql: Sql, now: number): void {
  let version = 0;
  let position = 0;
  const v = () => (version += 1);
  const iso = (at: number) => new Date(at).toISOString();

  const session = (id: string, o: SessionSeed = {}) => {
    const owner = o.owner ?? A;
    const created = now - (o.age ?? 3) * DAY;
    const active = o.active === undefined ? created : now - o.active * DAY;
    const turn = o.turn ?? "completed";
    const role = o.role ?? null;
    const summary = {
      lastSeq: turn === "none" ? 0 : 20,
      logEpoch: 1,
      epochStartSeq: 0,
      status: turn === "none" ? null : "idle",
      title: null,
      settings: { model: "m", effort: null, mode: "default", speed: null },
      activeTurnId: null,
      queued: [],
      asks: o.ask
        ? [{ id: "ask_h1", sessionId: id, turnId: "tn_1", kind: "question", status: "open", createdAt: iso(active), closedAt: null, closedBy: null, answer: null, approval: null, question: { text: "Which?" }, secret: null }]
        : [],
      subagents: [],
      lastTurn:
        turn === "none"
          ? null
          : { id: "tn_1", status: turn, endedAt: iso(active), text: turn === "failed" ? null : "Last words.", error: turn === "failed" ? { code: "out_of_credits", message: "Out of credits.\nTop up to continue." } : null, reason: null, forced: null },
      lastText: turn === "completed" ? "Last words." : null,
      context: { usedTokens: null, windowTokens: null },
      lastActiveAt: turn === "none" ? null : iso(active),
      syncedAt: null,
      revision: 1,
      lastAgentSeq: turn === "none" ? 0 : (o.agentSeq ?? 4),
      agentTitle: null,
      inbox: [],
    };
    sql.exec(
      `INSERT INTO session (id, owner, origin, machine, role, created_at, created_by, title, title_by, blocked, summary, last_active_at, version, audience)
       VALUES (?, ?, '{"type":"api","client":null,"slack":null}', 'org_t', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      owner,
      role,
      created,
      `user:${owner}`,
      o.title === undefined ? `Title of ${id}` : o.title,
      o.titleBy === undefined ? `agent:${id}` : o.titleBy,
      o.blocked || o.ask || turn === "failed" ? 1 : 0,
      JSON.stringify(summary),
      active,
      v(),
      o.audience ?? (role !== null ? `member:${owner}` : "org"),
    );
  };
  const place = (id: string, o: PlaceSeed = {}) => {
    const audience = sql.exec<{ audience: string }>("SELECT audience FROM session WHERE id = ?", id)[0]?.audience ?? "org";
    sql.exec(
      `INSERT INTO place (session_id, track_id, position, placed_by, parent_session, done_at, outcome, done_by, keep, brought_back_at, earlier_at, ready_seq, ready_what, ready_result, attention, version, audience)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      o.track ?? null,
      o.position ?? (position += 10),
      o.placedBy ?? `user:${A}`,
      o.parent ?? null,
      o.doneAt ?? null,
      o.outcome ?? null,
      o.doneAt ? `user:${A}` : null,
      o.keep ? 1 : 0,
      o.broughtBackAt ?? null,
      o.earlierAt ?? null,
      o.readySeq ?? null,
      o.readyWhat ?? null,
      o.readyResult ?? null,
      o.attention ?? null,
      v(),
      audience,
    );
    if (o.attention) sql.exec("UPDATE session SET blocked = 1 WHERE id = ?", id);
  };
  /** A thread: a session and its place. */
  const thread = (id: string, p: PlaceSeed = {}, s: SessionSeed = {}) => {
    session(id, s);
    place(id, p);
  };
  const track = (id: string, o: { owner?: string; name?: string | null; nameBy?: string | null; stand?: string | null; agent: string; position: number; doneAt?: number | null; makeAgent?: boolean; agentTurn?: "completed" | "failed" }) => {
    const owner = o.owner ?? A;
    if (o.makeAgent !== false) session(o.agent, { owner, role: "track", title: null, titleBy: null, age: 20, turn: o.agentTurn ?? "completed" });
    sql.exec(
      "INSERT INTO track (id, owner, name, name_by, stand, stand_at, agent_session, position, done_at, outcome, created_by, version, audience) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      id,
      owner,
      o.name === undefined ? id : o.name,
      o.nameBy ?? null,
      o.stand ?? null,
      o.stand ? now - 2 * DAY : null,
      o.agent,
      o.position,
      o.doneAt ?? null,
      o.doneAt ? "done" : null,
      `user:${owner}`,
      v(),
      `member:${owner}`,
    );
  };
  const proposal = (id: string, kind: string, target: string, by: string, what: string | null, args: unknown, state = "open") =>
    sql.exec("INSERT INTO proposal (id, kind, target, by, what, args, state, at_seq, version, audience) VALUES (?, ?, ?, ?, ?, ?, ?, 3, ?, 'org')", id, kind, target, by, what, JSON.stringify(args), state, v());
  const read = (member: string, id: string, seq: number) =>
    sql.exec("INSERT INTO read (member, session_id, read_seq, version, audience) VALUES (?, ?, ?, ?, ?)", member, id, seq, v(), `member:${member}`);

  // ------------------------------------------------------------------ tracks

  // Rule 1: a track that is not done, named by its owner, with a stand of two lines, a Doc and an agent session.
  track("trk_open", { name: "Launch", nameBy: `user:${A}`, stand: "Hold the release\nuntil the audit is in.", agent: "cs_agopen", position: 20 });
  sql.exec(`INSERT INTO doc (track_id, rev, text, spans, version, audience) VALUES ('trk_open', 2, 'Second text', '[{"from":0,"to":6,"by":"user:usr_a"}]', ?, ?)`, v(), `member:${A}`);
  sql.exec("INSERT INTO doc_rev (track_id, rev, by, at, text) VALUES ('trk_open', 1, 'user:usr_a', ?, 'First text'), ('trk_open', 2, 'agent:cs_agopen', ?, 'Second text')", now - 5 * DAY, now - 4 * DAY);
  // Rule 2: a done track with no open thread. It sorts first in its owner's order.
  track("trk_done", { name: "Shipped", agent: "cs_agdone", position: 10, doneAt: now - 9 * DAY });
  // Rule 3: a done track with an open thread (cs_r07).
  track("trk_doneopen", { name: "Half closed", agent: "cs_agdo", position: 30, doneAt: now - 8 * DAY });
  // Rule 1: a track whose agent session is not there, and that has no name.
  track("trk_noagent", { name: null, agent: "cs_missing", position: 40, makeAgent: false });
  // Rule 13: another person's track. Its agent's last turn failed (rule 32, on an area).
  track("trk_b", { owner: B, name: "B's", agent: "cs_agb", position: 10, agentTurn: "failed" });
  // Rule 14: a Slack-linked owner.
  track("trk_slack", { owner: S, name: "From Slack", agent: "cs_agslack", position: 10 });

  // ------------------------------------------------------------------ threads

  // Rule 5: no parent, in a track, placed by a person. Read to its end (rule 37).
  thread("cs_r05", { track: "trk_open" }, { title: "Plain", titleBy: `user:${A}`, agentSeq: 4 });
  read(A, "cs_r05", 4);
  // Rule 5: the parent is the track's agent session, which also placed it.
  thread("cs_r05agent", { track: "trk_open", parent: "cs_agopen", placedBy: "agent:cs_agopen" });
  // Rules 5, 38: no track, so its owner's default area.
  thread("cs_r05loose", { track: null, keep: true });
  // Rule 6: a child of a thread; and a child of that child.
  thread("cs_r06", { track: "trk_open", parent: "cs_r05", placedBy: "agent:cs_r05" });
  thread("cs_r06deep", { track: "trk_open", parent: "cs_r06", placedBy: "agent:cs_r06" });
  // Rule 7: a child a person placed in another track; the track is done, so rule 3 too.
  thread("cs_r07", { track: "trk_doneopen", parent: "cs_r05", placedBy: `user:${A}` });
  // Rule 10: a start session with a turn. Rule 8: its child is its helper.
  session("cs_r10", { role: "start" });
  place("cs_r10");
  thread("cs_r08helper", { parent: "cs_r10", placedBy: "agent:cs_r10" });
  // Rule 11: a start session nothing was said to. Rule 8: its child is its own work.
  session("cs_r11", { role: "start", turn: "none", title: null, titleBy: null });
  place("cs_r11");
  thread("cs_r08own", { parent: "cs_r11", placedBy: "agent:cs_r11" });
  // Rule 9: the parent is gone.
  thread("cs_r09", { track: "trk_open", parent: "cs_gone", placedBy: "agent:cs_gone" }, { agentSeq: 7 });
  read(A, "cs_r09", 2);
  // Rule 12: no place; one active yesterday, one last active a month ago.
  session("cs_r12new", { age: 2, active: 1 });
  session("cs_r12old", { age: 40, active: 30 });
  // Rule 13: A's thread in B's track, with an attention mark; B has read it to its end.
  thread("cs_r13", { track: "trk_b", placedBy: `user:${B}`, attention: "Needs B's eye" });
  read(B, "cs_r13", 4);
  // Rule 14: a Slack-linked owner's threads, in their track and loose.
  thread("cs_r14", { track: "trk_slack", placedBy: `user:${S}` }, { owner: S, audience: `member:${S}` });
  thread("cs_r14loose", { placedBy: `user:${S}` }, { owner: S, audience: `member:${S}` });
  // Rule 15: done, with an outcome in words; under Earlier, as a done thread is.
  thread("cs_r15", { track: "trk_open", doneAt: now - 6 * DAY, outcome: "Shipped in 4.2", earlierAt: now - 6 * DAY });
  // Rules 4, 15: done in the done track, with the default outcome.
  thread("cs_r04", { track: "trk_done", doneAt: now - 10 * DAY, outcome: "done", earlierAt: now - 10 * DAY });
  // Rule 16: a done child.
  thread("cs_r16", { track: "trk_open", parent: "cs_r05", placedBy: "agent:cs_r05", doneAt: now - 1 * DAY, outcome: "done" });
  // Rule 17: under Earlier.
  thread("cs_r17", { track: "trk_open", earlierAt: now - 12 * DAY }, { age: 30 });
  // Rule 18: brought back.
  thread("cs_r18", { track: "trk_open", broughtBackAt: now - 1 * DAY });
  // Rule 19: an open harness ask in the summary.
  thread("cs_r19", { track: "trk_open" }, { ask: true });
  // Rule 20: attention on a thread that becomes work.
  thread("cs_r20", { track: "trk_open", attention: "The flaky test\nis back." });
  // Rule 21: attention on a child.
  thread("cs_r21", { track: "trk_open", parent: "cs_r05", placedBy: "agent:cs_r05", attention: "Helper is stuck" });
  // Rule 22: an unseen ready mark that names a result.
  thread("cs_r22", { track: "trk_open", readySeq: 10, readyWhat: "The fix is up", readyResult: "res_r22" }, { agentSeq: 12 });
  read(A, "cs_r22", 4);
  sql.exec("INSERT INTO result (id, session_id, kind, ref, title, state, state_at, meta, version, audience) VALUES ('res_r22', 'cs_r22', 'pr', 'o/r#1', 'Fix', 'open', ?, '{}', ?, 'org')", now - DAY, v());
  // Rule 23: attention and an unseen ready mark.
  thread("cs_r23", { track: "trk_open", readySeq: 10, readyWhat: "Half of it is ready", attention: "Pick a region" });
  // Rule 24: an unseen ready mark on a child.
  thread("cs_r24", { track: "trk_open", parent: "cs_r05", placedBy: "agent:cs_r05", readySeq: 10, readyWhat: "Sub-part ready" });
  // Rule 25: a ready mark its owner has seen.
  thread("cs_r25", { track: "trk_open", readySeq: 3, readyWhat: "Seen already" });
  read(A, "cs_r25", 9);
  // Rules 26 to 28: an open proposal done, move and wrap, each on a thread that becomes work.
  thread("cs_r26", { track: "trk_open" });
  proposal("prp_r26", "done", "cs_r26", "agent:cs_agopen", "This one is finished.", { outcome: "merged" });
  thread("cs_r27", { track: "trk_open" });
  proposal("prp_r27", "move", "cs_r27", "agent:cs_agopen", "This belongs with the rest.", { trackId: "trk_noagent" });
  thread("cs_r28", { track: "trk_open" });
  proposal("prp_r28", "wrap", "cs_r28", "agent:cs_r28", "This has grown into its own thing.", { name: "Spin-off" });
  // Rule 29: an open edit of the track's Doc. Rule 30: an open done on the track.
  proposal("prp_r29", "edit", "trk_open", "agent:cs_r05", "Tighten the notes.", { baseRev: 2, text: "Third text", spans: [] });
  proposal("prp_r30", "done", "trk_open", "agent:cs_agopen", "Everything here has shipped.", {});
  // Rule 31: an open proposal on a child.
  thread("cs_r31", { track: "trk_open", parent: "cs_r05", placedBy: "agent:cs_r05" });
  proposal("prp_r31", "done", "cs_r31", "agent:cs_r05", "The helper is finished.", {});
  // Rule 32: a failed last turn on an open thread; and one under Earlier, which gets no ask.
  thread("cs_r32", { track: "trk_open" }, { turn: "failed", title: "Bill run" });
  sql.exec("INSERT INTO occurrence (n, key, kind, session_id, track_id, by, at, audience) VALUES (1, 'cs_r32:1:18', 'turn.failed', 'cs_r32', 'trk_open', NULL, ?, 'org')", now - DAY);
  sql.exec("UPDATE meta SET occ = 1 WHERE k = 1");
  thread("cs_r32earlier", { track: "trk_open", earlierAt: now - 3 * DAY }, { turn: "failed" });
  // Rule 33: a child whose last turn failed.
  thread("cs_r33", { track: "trk_open", parent: "cs_r05", placedBy: "agent:cs_r05" }, { turn: "failed" });
  // Proposals no ask can be raised for: a target that is gone, and one that was settled.
  proposal("prp_gone", "done", "cs_nothere", "agent:cs_agopen", "Gone.", {});
  proposal("prp_settled", "done", "cs_r05", "agent:cs_agopen", "Settled before.", {}, "dismissed");

  // ------------------------------------------------------------------ what stays as it is (rule 34), and ops (rule 36)

  sql.exec(`INSERT INTO pref (member, key, value, version, audience) VALUES (?, 'agent.tone', '"brief"', ?, ?)`, A, v(), `member:${A}`);
  sql.exec("INSERT INTO machine (id, state, revision, version, audience) VALUES ('org_t', 'running', 1, ?, 'org')", v());
  if (sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'attachment'").length > 0) {
    sql.exec(
      "INSERT INTO attachment (id, session_id, by, name, mimetype, bytes, state, created_at, state_at) VALUES ('at_1', 'cs_r05', 'user:usr_a', 'a.txt', 'text/plain', 3, 'attached', ?, ?)",
      now - DAY,
      now - DAY,
    );
  }
  const op = (id: string, name: string, sessionId: string | null, trackId: string | null, inverse: unknown) =>
    sql.exec(
      "INSERT INTO op (id, at, by, name, args, inverse, fields, session_id, track_id, at_seq, version, audience) VALUES (?, ?, 'user:usr_a', ?, '{}', ?, '{}', ?, ?, NULL, ?, 'org')",
      id,
      now - 60_000,
      name,
      inverse === null ? null : JSON.stringify(inverse),
      sessionId,
      trackId,
      v(),
    );
  // On a thread in a track; on a track alone; on a track's agent session; on a helper; on a session that is gone.
  op("op_thread", "thread.rename", "cs_r05", "trk_open", { title: null, titleBy: null });
  op("op_track", "track.rename", null, "trk_open", { name: "Before" });
  op("op_agent", "thread.writers", "cs_agopen", null, null);
  op("op_helper", "thread.rename", "cs_r06", "trk_open", { title: "Old" });
  op("op_nowhere", "thread.rename", "cs_nothere", null, { title: "Old" });

  sql.exec("UPDATE meta SET version = ? WHERE k = 1", version);
}

/** The helpers of rules 24 and 33: what needs the person by the old tables and is, on purpose, not shown by the new. */
export const HELPERS_24 = ["cs_r24"];
export const HELPERS_33 = ["cs_r33"];
