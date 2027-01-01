// Org's tables (spec 35.1), as `migrate` steps. Never reorder or edit a step that has shipped; add one.
// Beyond the spec's columns: `meta.org` (the organization's id, learned from the object's name or
// the first principal), `session.create_hash` (the create body's hash, for 37.2's "idempotent on
// id with the body's hash"), `session.owner_name`, `owner_email` (the API's `Session.owner`),
// `session.last_active_at` (the summary's `lastActiveAt`, else the creation time: a column so the list
// orders by it), `meta.api_access_default` (the default access of sessions not from Slack, spec 36.2;
// NULL is `owner`) and `meta.slack_access_default` (who drives a new Slack session: `open`, everyone in
// its thread, or `owner`; NULL is `open`).

import type { Sql } from "../../durable/sql.js";
import { alarms } from "../../durable/alarms.js";
import { scheduleTables } from "./schedule-rows.js";
import { surfaceTable } from "./surfaces.js";
import { addMachines } from "./machines.js";
import { PRIVATE_DUE } from "./bot-state.js";
import { HELD_DUE } from "./unattended.js";
import { refusedInput, type ThreadIn } from "./derive.js";

/**
 * The tables whose rows are in the feed, each with its key columns. `id` in a feed row is the last of them.
 * `place` and `track` left it with design 026: a thread's place is its `session` row's own columns, and a
 * track is the thread it became (`was_track`). Their tables stay in the store as the build before left them; only `place.track_id` is still read (legacy-projection.ts).
 */
export const FEED_TABLES = {
  session: ["id"],
  result: ["id"],
  proposal: ["id"],
  doc: ["session_id"],
  read: ["member", "session_id"],
  pref: ["member", "key"],
  machine: ["id"],
  op: ["id"],
  need: ["id"],
  note: ["id"],
  arrangement: ["id"],
  highlight: ["id"],
  schedule: ["id"],
} as const satisfies Record<string, readonly string[]>;
export type FeedTable = keyof typeof FEED_TABLES;
export const FEED_KINDS = Object.keys(FEED_TABLES) as FeedTable[];

const FEED = "version INTEGER NOT NULL, audience TEXT NOT NULL";
/** The feed tables of the first step; a later step makes its own table's feed index. */
const FIRST_FEED = ["session", "place", "track", "result", "proposal", "doc", "read", "pref", "machine", "op"];

/** The tables of the first step: the steps before the first deploy were folded into it, as nothing had stored them yet. */
const TABLES = [
  `CREATE TABLE meta (k INTEGER PRIMARY KEY CHECK (k = 1), version INTEGER NOT NULL, occ INTEGER NOT NULL,
     floor INTEGER NOT NULL DEFAULT 0, admins TEXT NOT NULL DEFAULT '[]', knowledge TEXT, org TEXT,
     api_access_default TEXT, slack_access_default TEXT)`,
  `INSERT INTO meta (k, version, occ) VALUES (1, 0, 0)`,
  `CREATE TABLE session (id TEXT PRIMARY KEY, owner TEXT NOT NULL, owner_name TEXT, owner_email TEXT, origin TEXT NOT NULL, slack_thread_key TEXT,
     machine TEXT NOT NULL, role TEXT, created_at INTEGER NOT NULL, created_by TEXT NOT NULL,
     title TEXT, title_by TEXT, former_titles TEXT NOT NULL DEFAULT '[]',
     writers TEXT NOT NULL DEFAULT '"members"', aside TEXT, metadata TEXT,
     blocked INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 0, summary TEXT NOT NULL,
     create_hash TEXT, ${FEED}, last_active_at INTEGER)`,
  `CREATE INDEX session_owner ON session (owner)`,
  `CREATE INDEX session_slack ON session (slack_thread_key) WHERE slack_thread_key IS NOT NULL`,
  `CREATE INDEX session_active ON session (last_active_at)`,
  `CREATE INDEX session_created ON session (created_at)`,
  `CREATE TABLE place (session_id TEXT PRIMARY KEY, track_id TEXT, position INTEGER NOT NULL, placed_by TEXT NOT NULL,
     parent_session TEXT, done_at INTEGER, outcome TEXT, done_by TEXT, keep INTEGER NOT NULL DEFAULT 0,
     brought_back_at INTEGER, earlier_at INTEGER, ready_seq INTEGER, ready_what TEXT, ready_result TEXT, attention TEXT,
     ${FEED})`,
  `CREATE INDEX place_track ON place (track_id)`,
  `CREATE INDEX place_parent ON place (parent_session) WHERE parent_session IS NOT NULL`,
  `CREATE TABLE track (id TEXT PRIMARY KEY, owner TEXT NOT NULL, name TEXT, name_by TEXT, former_names TEXT NOT NULL DEFAULT '[]',
     stand TEXT, stand_at INTEGER, agent_session TEXT NOT NULL, position INTEGER NOT NULL,
     keep INTEGER NOT NULL DEFAULT 0, done_at INTEGER, outcome TEXT, created_by TEXT NOT NULL, ${FEED})`,
  `CREATE INDEX track_agent ON track (agent_session)`,
  `CREATE TABLE result (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, kind TEXT NOT NULL, ref TEXT NOT NULL, title TEXT,
     state TEXT, state_at INTEGER, meta TEXT, ${FEED}, UNIQUE (session_id, kind, ref))`,
  `CREATE INDEX result_ref ON result (kind, ref)`,
  `CREATE TABLE proposal (id TEXT PRIMARY KEY, kind TEXT NOT NULL, target TEXT NOT NULL, by TEXT NOT NULL, what TEXT,
     args TEXT, state TEXT NOT NULL, at_seq INTEGER, ${FEED})`,
  `CREATE INDEX proposal_target ON proposal (target, state)`,
  `CREATE TABLE doc (track_id TEXT PRIMARY KEY, rev INTEGER NOT NULL, text TEXT NOT NULL, spans TEXT NOT NULL, ${FEED})`,
  `CREATE TABLE doc_rev (track_id TEXT, rev INTEGER, by TEXT NOT NULL, at INTEGER NOT NULL, text TEXT NOT NULL, PRIMARY KEY (track_id, rev))`,
  `CREATE TABLE review (result_id TEXT PRIMARY KEY, head TEXT NOT NULL, parts TEXT NOT NULL)`,
  `CREATE TABLE read (member TEXT, session_id TEXT, read_seq INTEGER NOT NULL, ${FEED}, PRIMARY KEY (member, session_id))`,
  `CREATE TABLE pref (member TEXT, key TEXT, value TEXT NOT NULL, ${FEED}, PRIMARY KEY (member, key))`,
  `CREATE TABLE machine (id TEXT PRIMARY KEY, state TEXT NOT NULL, revision INTEGER NOT NULL, ${FEED})`,
  `CREATE TABLE op (id TEXT PRIMARY KEY, at INTEGER NOT NULL, by TEXT NOT NULL, name TEXT NOT NULL, args TEXT NOT NULL,
     inverse TEXT, fields TEXT NOT NULL, session_id TEXT, track_id TEXT, at_seq INTEGER, undone_by TEXT, ${FEED})`,
  `CREATE INDEX op_session ON op (session_id)`,
  `CREATE INDEX op_track ON op (track_id)`,
  `CREATE TABLE gone (kind TEXT, id TEXT, audience TEXT, version INTEGER NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (kind, id, audience))`,
  `CREATE INDEX gone_version ON gone (version, audience)`,
  `CREATE TABLE occurrence (n INTEGER PRIMARY KEY, key TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, session_id TEXT, track_id TEXT,
     by TEXT, at INTEGER NOT NULL, audience TEXT NOT NULL)`,
  ...FIRST_FEED.map((table) => `CREATE INDEX ${table}_feed ON ${table} (version, audience)`),
];

export const STEPS: ((sql: Sql) => void)[] = [
  (sql) => {
    for (const statement of TABLES) sql.exec(statement);
    // Ageing starts (it re-arms itself); the knowledge repository setting is carried over, once, from the
    // retired Work board, and the default access settings from the Computer that held them (`accessDefault`, `apiAccessDefault`).
    alarms.set(sql, "age", 0);
    alarms.set(sql, "board", 0);
    alarms.set(sql, "accessCarry", 0);
  },
  // `result.pull` (work 118).
  addPull,
  // Attachments (work 126, section 5): the rows of what people upload for a message. Not in the feed;
  // the objects are in the attachments' store (attachments/store.ts), keyed `<org>/<session>/<id>` (org/attachments.ts).
  attachmentTable,
  // An agent's files (design 022, 5.1, 5.3): the event a row is tied to, its author and `external`, a failed row's
  // `note`, and the private Slack ids a deletion there names, each indexed.
  addAgentFiles,
  // CI runners (work 168): `meta.ci`, the organization's CI settings as JSON (org/ci-settings.ts); NULL is off.
  addCiSettings,
  // Where a row was raised (design 026 5.1; work 174 4.2, the additive server): the call and the turn beside `at_seq`.
  addAnchors,
  // Needs and notes (design 026 sections 5.2, 5.3, 6; work 174 stage 1), and an op's `cause`.
  addNeeds,
  // Threads with parents (design 026 5.4, 6; work 174 5.1): a place's columns on `session`, and every track as the thread of its agent.
  addThings,
  // The usage row of a created session was owed in the session's own group, ahead of its first turn; a
  // store where that call fails held every later delivery to the session behind it. It has its own group now.
  regroupUsage,
  // Surfaces (design 022 3.1): a row per surface connected to a session. Those of the sessions there already are
  // made by the `surfaceCarry` alarm, as their ids are hashes (surfaces.ts `carry`).
  surfaces,
  // People's Slack files (design 022, 5.3): `meta.slack_files`, the organization's `slackFiles` setting; NULL is `copy`.
  addSlackFiles,
  // What stands above a thread's text box (design 026 4.3; work 189): its summary and suggested replies.
  addPage,
  // A person's actor (work 182): the session that is it, what it is asked and what it heard (org/actor.ts).
  actorTables,
  // How a thread's page differs from its default (design 026 4.3, 6.2; work 176).
  addArrangement,
  // Highlights (work 194): passages of a thread a person marked, which stay marked and which links name.
  highlightTable,
  // Links between threads (work 194, links.ts); the threads there already are read by the `links` alarm.
  linkTables,
  scheduleTables,
  // Work 207: `blocked` again by the rule that leaves out an agent's or the platform's refused turn, so a thread red for one clears now.
  reblockRefused,
  // The limit on unattended turns, since removed: what a thread it held waits with (unattended.ts).
  held,
  // Design 028 7: `session.bot`, a top-level thread that does not end.
  addBot,
  // The limit is gone: what it held goes on.
  letHeldGo,
  // Design 028 5.10: when a bot was last checked in on (check-in.ts).
  addCheckIn,
  // Design 028 3.2: a bot's conversations, and its feed.
  addConversations,
  // Design 028 3.2: where a thread that became a bot stood in its own log.
  addBotFromSeq,
  // Design 031 3.4: what each bot has used.
  addBotUse,
  // Design 031 1: what a bot is to others, and whom a thread acts as.
  addBotState,
  // Design 031 5: what a published bot asks its owner for, and which sessions asked.
  addBotAsks,
  // Design 031 7: the count of changes to what a published bot can use.
  addGrantsRev,
  // Design 031 7: where the events of a published bot's deleted threads stood, for the cursors that name them.
  goneEvents,
  // Design 031 4: what a published bot was asked to be, by which publishing it again finds it.
  addPublishedWith,
  // Work 224: an organization's extra machines (org/machines.ts): `meta.machines`, its settings; `machine_extra`, the list.
  addMachines,
];

/**
 * `blocked` recomputed (`Tx.reblock`) for every blocked session with no open need: a refused turn of an
 * agent or the platform made one blocked, and only a later summary would have cleared it. Every row it
 * clears takes one new version, so the feed carries them.
 */
export function reblockRefused(sql: Sql): void {
  let version: number | null = null;
  for (const s of sql.exec<{ id: string; summary: string }>("SELECT id, summary FROM session WHERE blocked = 1")) {
    if (sql.exec("SELECT 1 FROM need WHERE session_id = ? AND state = 'open' LIMIT 1", s.id).length > 0) continue;
    let summary: { asks?: { status: string }[]; lastTurn?: { status: string } | null; inbox?: ThreadIn["inbox"] };
    try {
      summary = (JSON.parse(s.summary) as typeof summary | null) ?? {};
    } catch {
      continue;
    }
    if ((summary.asks ?? []).some((a) => a.status === "open") || summary.lastTurn?.status === "failed") continue;
    if (refusedInput({ inbox: summary.inbox ?? [] } as ThreadIn) !== null) continue;
    version ??= sql.exec<{ version: number }>("UPDATE meta SET version = version + 1 WHERE k = 1 RETURNING version")[0]!.version;
    sql.exec("UPDATE session SET blocked = 0, version = ? WHERE id = ?", version, s.id);
  }
}

/** The links' tables, none of them in the feed; `IF NOT EXISTS`, so `completeFolded` may run it too. */
function linkTables(sql: Sql): void {
  if (columnsOf(sql, "link").size > 0) return;
  // `from_seq`: the message it is in, 0 for the summary. `grants`: the agent of `from_session` may read `to_session` for it.
  sql.exec(`CREATE TABLE link (from_session TEXT NOT NULL, from_seq INTEGER NOT NULL, to_session TEXT NOT NULL, to_seq INTEGER, passage TEXT,
     by TEXT NOT NULL, words TEXT NOT NULL, grants INTEGER NOT NULL, at INTEGER NOT NULL)`);
  sql.exec("CREATE INDEX link_from ON link (from_session, at)");
  sql.exec("CREATE INDEX link_to ON link (to_session, at)");
  // How far each thread's messages were read. `want`: raised by each thing written since, 0 when all is read. `live`: 0 for one only the migration asked for, which waits.
  sql.exec("CREATE TABLE linked (session_id TEXT PRIMARY KEY, cursor TEXT, want INTEGER NOT NULL DEFAULT 0, live INTEGER NOT NULL DEFAULT 0, tries INTEGER NOT NULL DEFAULT 0)");
  sql.exec("INSERT INTO linked (session_id, want) SELECT id, 1 FROM session ORDER BY created_at");
  if (sql.exec("SELECT 1 FROM linked LIMIT 1").length > 0) alarms.set(sql, "links", 0);
}

/** The highlight table; `IF NOT EXISTS`, so `completeFolded` may run it too. */
function highlightTable(sql: Sql): void {
  sql.exec(`CREATE TABLE IF NOT EXISTS highlight (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, at_seq INTEGER NOT NULL, passage TEXT NOT NULL,
     by TEXT NOT NULL, created_at INTEGER NOT NULL, ${FEED})`);
  // The same words of the same message are highlighted once, whoever does it again.
  sql.exec("CREATE UNIQUE INDEX IF NOT EXISTS highlight_passage ON highlight (session_id, at_seq, passage)");
  sql.exec("CREATE INDEX IF NOT EXISTS highlight_feed ON highlight (version, audience)");
}

/** The columns of a thread's page on `session`; each only when missing, so `completeFolded` may run it too. */
function addPage(sql: Sql): void {
  const have = columnsOf(sql, "session");
  for (const [column, type] of [["page_summary", "TEXT"], ["page_summary_at", "INTEGER"], ["page_replies", "TEXT"], ["page_replies_at", "INTEGER"], ["page_hidden_at", "INTEGER"]] as const) {
    if (!have.has(column)) sql.exec(`ALTER TABLE session ADD COLUMN ${column} ${type}`);
  }
}

/** `meta.slack_files`; only when missing, so `completeFolded` may run it too. */
function addSlackFiles(sql: Sql): void {
  if (!columnsOf(sql, "meta").has("slack_files")) sql.exec("ALTER TABLE meta ADD COLUMN slack_files TEXT");
}

/** `session.bot`, and `bot_by`, who last set it; each only when missing, so `completeFolded` may run it too. */
function addBot(sql: Sql): void {
  const have = columnsOf(sql, "session");
  if (!have.has("bot")) sql.exec("ALTER TABLE session ADD COLUMN bot INTEGER NOT NULL DEFAULT 0");
  if (!have.has("bot_by")) sql.exec("ALTER TABLE session ADD COLUMN bot_by TEXT");
}

/** `session.checked_at` and `checks`; each only when missing, so `completeFolded` may run it too. */
function addCheckIn(sql: Sql): void {
  const have = columnsOf(sql, "session");
  if (!have.has("checked_at")) sql.exec("ALTER TABLE session ADD COLUMN checked_at INTEGER");
  if (!have.has("checks")) sql.exec("ALTER TABLE session ADD COLUMN checks INTEGER NOT NULL DEFAULT 0");
}

/**
 * A bot's conversations and its feed (design 028 3.2). On `session`: `conversation_key`, the key a conversation is
 * addressed by beneath its bot, set at insert and never changed; `told`, on a bot's row, the `n` of `bot_event` its
 * own thread holds up to (null: nothing yet); `telling`, the `n` the one outstanding hand-up ends at (null: none).
 *
 * `bot_event` is the feed: every event in or beneath a bot, whole, written once and never updated. `n` orders a
 * bot's events as Org wrote them and is a cursor's place, so it is never given twice: `AUTOINCREMENT` keeps the
 * count apart from the rows, and a row deleted with its session frees no number, also when it was the newest.
 * One count for the organization, so a bot's own run of `n` skips. `key` is what makes a write happen once
 * (`INSERT … ON CONFLICT(key) DO NOTHING`). Not in the feed of rows clients sync (`FEED_TABLES`).
 * Each part only when missing, so `completeFolded` may run it too.
 */
export function addConversations(sql: Sql): void {
  const have = columnsOf(sql, "session");
  for (const [column, type] of [["conversation_key", "TEXT"], ["told", "INTEGER"], ["telling", "INTEGER"]] as const) {
    if (!have.has(column)) sql.exec(`ALTER TABLE session ADD COLUMN ${column} ${type}`);
  }
  sql.exec(
    `CREATE TABLE IF NOT EXISTS bot_event (n INTEGER PRIMARY KEY AUTOINCREMENT, bot TEXT NOT NULL, key TEXT NOT NULL UNIQUE, type TEXT NOT NULL,
       session_id TEXT NOT NULL, seq INTEGER, turn_id TEXT, message_id TEXT, need_id TEXT, unasked INTEGER, by TEXT,
       data TEXT NOT NULL, at INTEGER NOT NULL)`,
  );
  // A bot's feed in order; and one session's part of it: a conversation's page, its newest row, and what goes with the session.
  sql.exec("CREATE INDEX IF NOT EXISTS bot_event_bot ON bot_event (bot, n)");
  sql.exec("CREATE INDEX IF NOT EXISTS bot_event_session ON bot_event (session_id, n)");
}

/**
 * `session.bot_from_seq` (design 028 3.2), on a bot's row: the end of its own log when it became a bot, written once
 * by `becomeBot`; null for a bot that was one from its start. Only when missing, so `completeFolded` may run it too.
 */
export function addBotFromSeq(sql: Sql): void {
  if (!columnsOf(sql, "session").has("bot_from_seq")) sql.exec("ALTER TABLE session ADD COLUMN bot_from_seq INTEGER");
}

/**
 * What a published bot asks its owner for (asks.ts). `owner_user`: under which of the owner's identities the edge found
 * the connection; internal, so it is here and not in the need. It runs `addNeeds` first: a store from before the fold
 * runs this step by its count and is only then given `need` (`completeFolded`).
 */
function addBotAsks(sql: Sql): void {
  addNeeds(sql);
  if (columnsOf(sql, "need").has("proposal")) return;
  sql.exec("ALTER TABLE need ADD COLUMN proposal TEXT");
  sql.exec("CREATE TABLE bot_ask (need_id TEXT NOT NULL, session_id TEXT NOT NULL, owner_user TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (need_id, session_id))");
  sql.exec("CREATE INDEX bot_ask_session ON bot_ask (session_id)");
}

/** `session.grants_rev` (bot-grants.ts); and whose a connection is, is looked up when it is given. Only when missing, so `completeFolded` may run it too. */
function addGrantsRev(sql: Sql): void {
  if (!columnsOf(sql, "session").has("grants_rev")) sql.exec("ALTER TABLE session ADD COLUMN grants_rev INTEGER NOT NULL DEFAULT 0");
  if (columnsOf(sql, "bot_ask").has("owner_user")) sql.exec("ALTER TABLE bot_ask DROP COLUMN owner_user");
}

/**
 * `bot_event_gone` (bot-feed.ts `placeOf`): no content, only the place. Kept as `bot_event` is, for good: a client may
 * come back with a cursor after any time, and a deleted thread leaves less than it took while it was there.
 * `IF NOT EXISTS`, so `completeFolded` may run it too.
 */
function goneEvents(sql: Sql): void {
  sql.exec("CREATE TABLE IF NOT EXISTS bot_event_gone (key TEXT PRIMARY KEY, bot TEXT NOT NULL, n INTEGER NOT NULL)");
}

/** `session.published_with` (publish.ts). Only when missing, so `completeFolded` may run it too. */
function addPublishedWith(sql: Sql): void {
  if (!columnsOf(sql, "session").has("published_with")) sql.exec("ALTER TABLE session ADD COLUMN published_with TEXT");
}

/**
 * What each bot has been seen to do (design 031 3.4, bot-uses.ts), and `meta.uses_since`, when recording it began here.
 * Not in the feed of rows clients sync. Only when missing, so `completeFolded` may run it too.
 */
function addBotUse(sql: Sql): void {
  if (columnsOf(sql, "meta").has("uses_since")) return;
  sql.exec("ALTER TABLE meta ADD COLUMN uses_since INTEGER");
  sql.exec("UPDATE meta SET uses_since = ?", Date.now());
  sql.exec(
    `CREATE TABLE bot_use (bot TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL, operation TEXT NOT NULL, label TEXT NOT NULL,
       first_at INTEGER NOT NULL, last_at INTEGER NOT NULL, PRIMARY KEY (bot, kind, id, operation))`,
  );
}

/** A bot's state and a thread's subject (design 031 1). Bots shared until now are made private by an alarm, once (`privateBots`). */
export function addBotState(sql: Sql): void {
  const has = columnsOf(sql, "session");
  if (has.has("subject")) return;
  for (const column of ["subject TEXT", "bot_audience TEXT", "published_from TEXT", "opened_at INTEGER"]) sql.exec(`ALTER TABLE session ADD COLUMN ${column}`);
  sql.exec("CREATE INDEX IF NOT EXISTS session_published_from ON session (published_from) WHERE published_from IS NOT NULL");
  if (sql.exec("SELECT 1 FROM session WHERE bot = 1 LIMIT 1").length > 0) alarms.set(sql, PRIVATE_DUE, 0);
}

/** `session.held` and `lifts`; only when missing, so `completeFolded` may run it too. */
function held(sql: Sql): void {
  const have = columnsOf(sql, "session");
  if (!have.has("held")) sql.exec("ALTER TABLE session ADD COLUMN held TEXT");
  if (!have.has("lifts")) sql.exec("ALTER TABLE session ADD COLUMN lifts INTEGER NOT NULL DEFAULT 0");
}

/** The alarm that lets go of what the limit held, and what was still owed to logs about it. */
function letHeldGo(sql: Sql): void {
  sql.exec("DELETE FROM _owed WHERE call = 'SessionLog.attended'");
  alarms.set(sql, HELD_DUE, 0);
}

function surfaces(sql: Sql): void {
  surfaceTable(sql);
  alarms.set(sql, "surfaceCarry", 0);
}

/** Owed `usage.created` calls written before they had a group of their own leave their session's group. */
export function regroupUsage(sql: Sql): void {
  sql.exec("UPDATE _owed SET grp = 'usage:' || grp WHERE call = 'usage.created' AND grp NOT LIKE 'usage:%'");
}

const columnsOf = (sql: Sql, table: string): Set<string> => new Set(sql.exec<{ name: string }>(`PRAGMA table_info(${table})`).map((column) => column.name));

/**
 * `need` and `note` (design 026 5.2, 5.3), both in the feed, and an op's `cause`. Each only when missing, so
 * `completeFolded` may run it too. It runs `addAnchors` first: a store that ran this step before the anchors
 * had a step of their own (a development stack) counts one step fewer than it ran, and is never given that step.
 */
export function addNeeds(sql: Sql): void {
  addAnchors(sql);
  sql.exec(
    `CREATE TABLE IF NOT EXISTS need (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, what TEXT NOT NULL, options TEXT, recommend INTEGER,
       holds TEXT, state TEXT NOT NULL, answer TEXT, answered_by TEXT, answered_at INTEGER,
       at_seq INTEGER NOT NULL, at_call TEXT, turn_id TEXT, created_at INTEGER NOT NULL, ${FEED})`,
  );
  sql.exec("CREATE INDEX IF NOT EXISTS need_session ON need (session_id, state)");
  sql.exec("CREATE INDEX IF NOT EXISTS need_feed ON need (version, audience)");
  sql.exec(
    `CREATE TABLE IF NOT EXISTS note (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, what TEXT NOT NULL, result_id TEXT,
       at_seq INTEGER NOT NULL, at_call TEXT, turn_id TEXT, created_at INTEGER NOT NULL, ${FEED})`,
  );
  sql.exec("CREATE INDEX IF NOT EXISTS note_session ON note (session_id)");
  sql.exec("CREATE INDEX IF NOT EXISTS note_feed ON note (version, audience)");
  if (!columnsOf(sql, "op").has("cause")) sql.exec("ALTER TABLE op ADD COLUMN cause TEXT");
}

/**
 * The arrangement (design 026 4.3): one row per thing whose place on a page is not the default, keyed
 * `<page's thread>:<thing>`. `set_by` is who last set it. `IF NOT EXISTS`, so `completeFolded` may run it too.
 */
export function addArrangement(sql: Sql): void {
  sql.exec(
    `CREATE TABLE IF NOT EXISTS arrangement (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, thing TEXT NOT NULL,
       visible INTEGER NOT NULL DEFAULT 1, set_by TEXT, ${FEED})`,
  );
  sql.exec("CREATE INDEX IF NOT EXISTS arrangement_session ON arrangement (session_id)");
  sql.exec("CREATE INDEX IF NOT EXISTS arrangement_thing ON arrangement (thing)");
  sql.exec("CREATE INDEX IF NOT EXISTS arrangement_feed ON arrangement (version, audience)");
}

/**
 * Where a row was raised (design 026 5.1): `at_call` and `turn_id` beside `at_seq` on `result`, `proposal` and
 * `op`, and a result's `created_at` (its session's for a row from before, never 0). Each only when missing, so
 * `completeFolded` may run it too, and so may the step that adds needs and notes after it.
 */
export function addAnchors(sql: Sql): void {
  const add = (table: string, columns: Record<string, string>) => {
    const have = columnsOf(sql, table);
    for (const [column, type] of Object.entries(columns)) if (!have.has(column)) sql.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    return have;
  };
  add("result", { at_seq: "INTEGER", at_call: "TEXT", turn_id: "TEXT", created_at: "INTEGER" });
  // Whenever a result has none, not only when the column is new: a build from before this one, running again
  // after a rollback, writes results without it. One read of `result` on a wake that finds nothing to do.
  if (sql.exec("SELECT 1 FROM result WHERE created_at IS NULL LIMIT 1").length) {
    sql.exec("UPDATE result SET created_at = (SELECT created_at FROM session WHERE session.id = result.session_id) WHERE created_at IS NULL");
    sql.exec("UPDATE result SET created_at = COALESCE(state_at, CAST(strftime('%s', 'now') AS INTEGER) * 1000) WHERE created_at IS NULL");
  }
  add("proposal", { at_call: "TEXT", turn_id: "TEXT" });
  add("op", { at_call: "TEXT", turn_id: "TEXT" });
}

/** `meta.ci` (work 168); only when missing, so `completeFolded` may run it too. */
function addCiSettings(sql: Sql): void {
  if (sql.exec<{ name: string }>("PRAGMA table_info(meta)").some((column) => column.name === "ci")) return;
  sql.exec("ALTER TABLE meta ADD COLUMN ci TEXT");
}

/** `result.pull` (work 118): what the platform holds of a pull request, apart from the agent's `meta`. `checks` moves to it. */
function addPull(sql: Sql): void {
  if (sql.exec<{ name: string }>("PRAGMA table_info(result)").some((column) => column.name === "pull")) return;
  sql.exec("ALTER TABLE result ADD COLUMN pull TEXT");
  sql.exec(
    "UPDATE result SET pull = json_object('checks', json_extract(meta, '$.checks')), meta = json_remove(meta, '$.checks') WHERE kind = 'pr' AND json_extract(meta, '$.checks') IS NOT NULL",
  );
}

/** The attachment table (step 3); `IF NOT EXISTS` so `completeFolded` gives it to a store whose count skips the step. */
function attachmentTable(sql: Sql): void {
  sql.exec(
    `CREATE TABLE IF NOT EXISTS attachment (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, by TEXT NOT NULL,
       name TEXT NOT NULL, mimetype TEXT NOT NULL, bytes INTEGER NOT NULL,
       state TEXT NOT NULL, etag TEXT, turn_id TEXT, message_id TEXT,
       created_at INTEGER NOT NULL, state_at INTEGER NOT NULL, purge_at INTEGER)`,
  );
  sql.exec("CREATE INDEX IF NOT EXISTS attachment_session ON attachment (session_id)");
  sql.exec("CREATE INDEX IF NOT EXISTS attachment_state ON attachment (state, state_at)");
}

/** The columns of an agent's files (step 4); each only when missing, so `completeFolded` may run it too. */
function addAgentFiles(sql: Sql): void {
  const have = new Set(sql.exec<{ name: string }>("PRAGMA table_info(attachment)").map((column) => column.name));
  for (const column of ["author", "external", "event_id", "note", "slack_file_id", "slack_message_ts"]) {
    if (!have.has(column)) sql.exec(`ALTER TABLE attachment ADD COLUMN ${column} TEXT`);
  }
  sql.exec("CREATE INDEX IF NOT EXISTS attachment_slack_file ON attachment (slack_file_id) WHERE slack_file_id IS NOT NULL");
  sql.exec("CREATE INDEX IF NOT EXISTS attachment_slack_message ON attachment (slack_message_ts) WHERE slack_message_ts IS NOT NULL");
}

/**
 * A store whose steps ran before they were folded into one (a development stack deployed between the
 * two): its count (6 or 8) says nothing is left to apply, so it is given what it lacks: the
 * `meta.slack_access_default` column and the carry-over the last folded steps held, when it stopped
 * before them, the attachment table and its columns (steps 3 and 4, added after the fold), and the surface table (step 10).
 * A no-op on every other store.
 */
export function completeFolded(sql: Sql): void {
  // Such a store counts more steps applied than there are now, so a step added since the fold is not run for it.
  addPull(sql);
  if (!sql.exec<{ name: string }>("PRAGMA table_info(meta)").some((column) => column.name === "slack_access_default")) {
    sql.exec("ALTER TABLE meta ADD COLUMN slack_access_default TEXT");
    alarms.set(sql, "accessCarry", 0);
  }
  const attachment = sql.exec<{ name: string }>("PRAGMA table_info(attachment)");
  if (!attachment.length) attachmentTable(sql);
  else if (!attachment.some((column) => column.name === "purge_at")) sql.exec("ALTER TABLE attachment ADD COLUMN purge_at INTEGER");
  addAgentFiles(sql);
  addCiSettings(sql);
  addMachines(sql);
  addAnchors(sql);
  addNeeds(sql);
  addThings(sql);
  if (!sql.exec("PRAGMA table_info(surface)").length) surfaces(sql);
  addSlackFiles(sql);
  addPage(sql);
  actorTables(sql);
  addArrangement(sql);
  highlightTable(sql);
  linkTables(sql);
  scheduleTables(sql);
  held(sql);
  addBot(sql);
  addCheckIn(sql);
  addConversations(sql);
  addBotFromSeq(sql);
  addBotUse(sql);
  addBotState(sql);
  addBotAsks(sql);
  addGrantsRev(sql);
  goneEvents(sql);
  addPublishedWith(sql);
}

/** The actor's tables (work 182, org/actor.ts), none of them in the feed; `IF NOT EXISTS`, so `completeFolded` may run it too. */
function actorTables(sql: Sql): void {
  sql.exec("CREATE TABLE IF NOT EXISTS actor (owner TEXT PRIMARY KEY, session_id TEXT NOT NULL UNIQUE)");
  // Beside a `route` op: as whom its words are delivered, and until when the actor may answer.
  sql.exec("CREATE TABLE IF NOT EXISTS route (op_id TEXT PRIMARY KEY, owner TEXT NOT NULL, principal TEXT NOT NULL, person TEXT NOT NULL, deadline INTEGER, at INTEGER NOT NULL)");
  // Threads begun outside the app with no place, which the actor is yet to be told of; and where their first message is.
  sql.exec("CREATE TABLE IF NOT EXISTS began (session_id TEXT PRIMARY KEY, owner TEXT NOT NULL, epoch INTEGER NOT NULL, seq INTEGER NOT NULL, at INTEGER NOT NULL, told INTEGER NOT NULL DEFAULT 0)");
  // What the person put right of what the actor did: the latest are in each of its turns.
  sql.exec("CREATE TABLE IF NOT EXISTS correction (n INTEGER PRIMARY KEY AUTOINCREMENT, owner TEXT NOT NULL, what TEXT NOT NULL, at INTEGER NOT NULL)");
  // Where a message sent elsewhere came from: the thread it went to may read that one.
  sql.exec("CREATE TABLE IF NOT EXISTS sent_from (session_id TEXT NOT NULL, from_session TEXT NOT NULL, from_seq INTEGER, at INTEGER NOT NULL, PRIMARY KEY (session_id, from_session))");
  // Words sent to a thread at work, whose turn has not begun: what its agent is told when it does. `back`: they were taken back since.
  sql.exec("CREATE TABLE IF NOT EXISTS sent_waiting (turn_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, op_id TEXT NOT NULL, from_session TEXT, from_seq INTEGER, back TEXT)");
  sql.exec("CREATE INDEX IF NOT EXISTS sent_waiting_session ON sent_waiting (session_id)");
  sql.exec("CREATE INDEX IF NOT EXISTS sent_from_source ON sent_from (from_session)");
}

/** After this long without activity a thread with no place is put in Earlier by the migration (work 174 5.1 rule 10). */
const MIGRATE_EARLIER_MS = 7 * 24 * 3_600_000;
/** How many rows the migration stamps with one feed version (work 174 5.1). */
const STAMP_BATCH = 500;
/** The alarm that removes the start sessions that never ran a turn (work 174 5.1 rule 9). */
export const START_PURGE = "startPurge";

/** A start session nothing was ever sent to: no turn ran, runs or waits. */
export function turnless(summary: string): boolean {
  let v: { lastSeq?: number; lastTurn?: unknown; activeTurnId?: unknown; queued?: unknown[]; inbox?: unknown[]; lastText?: unknown } = {};
  try {
    v = JSON.parse(summary) as typeof v;
  } catch {
    return false;
  }
  return (v.lastTurn ?? null) === null && (v.activeTurnId ?? null) === null && (v.lastText ?? null) === null && !(v.queued?.length) && !(v.inbox?.length);
}

/**
 * Design 026's threads with parents. The columns a `place` row held go onto `session` (`parent_session`,
 * `position`, `placed_by`, `done_at`, `done_by`, `outcome`, `keep`, `brought_back_at`, `earlier_at`), with
 * `thing_since` and `was_track`; a Doc gets `session_id`, the thread it belongs to. Then, once (`meta.things`
 * is the feed version the copy ended at, `meta.things_at` when it ran; NULL until it ran), every track becomes the thread of its agent and
 * every place is copied (work 174 5.1, rules 1 to 23, in `copyTracks`). It adds and copies: `place`, `track`
 * and `doc.track_id` stay as they are (`place.track_id` is still read, for the clients that read tracks:
 * legacy-projection.ts). Each part only when missing, so `completeFolded` may run it too.
 */
export function addThings(sql: Sql): void {
  // A store that counted fewer steps than it had run comes here before `completeFolded`: the tables the copy writes to must be there.
  addNeeds(sql);
  const add = (table: string, columns: Record<string, string>) => {
    const have = columnsOf(sql, table);
    for (const [column, type] of Object.entries(columns)) if (!have.has(column)) sql.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  };
  // `stand`, `stand_at`: a track's stand, for the clients that still read tracks (legacy-projection.ts).
  const hadStand = columnsOf(sql, "session").has("stand");
  add("session", {
    stand: "TEXT",
    stand_at: "INTEGER",
    parent_session: "TEXT",
    position: "INTEGER NOT NULL DEFAULT 0",
    placed_by: "TEXT",
    done_at: "INTEGER",
    done_by: "TEXT",
    outcome: "TEXT",
    keep: "INTEGER NOT NULL DEFAULT 0",
    brought_back_at: "INTEGER",
    earlier_at: "INTEGER",
    thing_since: "INTEGER",
    was_track: "TEXT",
  });
  add("doc", { session_id: "TEXT" });
  // `things_at`: when the copy ran here, the time to restore this store to a point before (point-in-time recovery).
  add("meta", { things: "INTEGER", things_at: "INTEGER" });
  sql.exec("CREATE INDEX IF NOT EXISTS session_parent ON session (parent_session) WHERE parent_session IS NOT NULL");
  sql.exec("CREATE INDEX IF NOT EXISTS session_was_track ON session (was_track) WHERE was_track IS NOT NULL");
  sql.exec("CREATE INDEX IF NOT EXISTS doc_session ON doc (session_id)");
  if (sql.exec<{ things: number | null }>("SELECT things FROM meta WHERE k = 1")[0]!.things !== null) {
    // A store copied before the stand had a column (a development stack): its tracks' stands, once.
    if (!hadStand) {
      sql.exec(
        `UPDATE session SET stand = (SELECT stand FROM track WHERE track.id = session.was_track), stand_at = (SELECT stand_at FROM track WHERE track.id = session.was_track)
           WHERE was_track IN (SELECT id FROM track WHERE stand IS NOT NULL)`,
      );
    }
    return;
  }
  copyTracks(sql, Date.now());
}

interface OldPlace {
  session_id: string;
  track_id: string | null;
  position: number;
  placed_by: string;
  parent_session: string | null;
  done_at: number | null;
  outcome: string | null;
  done_by: string | null;
  keep: number;
  brought_back_at: number | null;
  earlier_at: number | null;
  ready_seq: number | null;
  ready_what: string | null;
  ready_result: string | null;
  attention: string | null;
}
interface OldTrack {
  id: string;
  name: string | null;
  name_by: string | null;
  owner: string;
  agent_session: string;
  position: number;
  keep: number;
  done_at: number | null;
  outcome: string | null;
  created_by: string;
  audience: string;
  stand: string | null;
  stand_at: number | null;
}

/**
 * A track whose agent's session is gone still groups its threads: it becomes a plain top-level thread
 * with the gone session's id, the track's name, and no machine (nothing runs it, and no host is told of
 * it), so the threads that were in it stay together. Not for a track with no thread left in it.
 */
function standIn(sql: Sql, now: number): void {
  for (const t of sql.exec<OldTrack>("SELECT * FROM track WHERE agent_session NOT IN (SELECT id FROM session)")) {
    const inIt = sql.exec<{ created_at: number; summary: string }>(
      "SELECT session.created_at, session.summary FROM place JOIN session ON session.id = place.session_id WHERE place.track_id = ? ORDER BY session.created_at",
      t.id,
    );
    if (inIt.length === 0) continue;
    let settings: unknown = null;
    try {
      settings = (JSON.parse(inIt[0]!.summary) as { settings?: unknown }).settings ?? null;
    } catch {
      settings = null;
    }
    const summary = {
      lastSeq: 0, logEpoch: 1, epochStartSeq: 0, status: "idle", title: null,
      settings: settings ?? { model: null, effort: null, mode: null, speed: null },
      activeTurnId: null, queued: [], asks: [], subagents: [], lastTurn: null, lastText: null,
      context: { usedTokens: null, windowTokens: null }, lastActiveAt: null, syncedAt: null, revision: 0, lastAgentSeq: 0, agentTitle: null, inbox: [],
    };
    const created = Math.min(now, inIt[0]!.created_at);
    sql.exec("DELETE FROM gone WHERE kind = 'session' AND id = ?", t.agent_session);
    sql.exec(
      `INSERT INTO session (id, owner, origin, machine, role, created_at, created_by, title, title_by, summary, last_active_at, version, audience)
       VALUES (?, ?, ?, '', NULL, ?, ?, ?, ?, ?, ?, 0, ?)`,
      t.agent_session,
      t.owner,
      JSON.stringify({ type: "app", client: null, slack: null }),
      created,
      t.created_by,
      t.name,
      t.name !== null ? t.name_by : null,
      JSON.stringify(summary),
      created,
      t.audience,
    );
  }
}

/**
 * The one copy from tracks and places to threads with parents (work 174 5.1; the rule numbers are its).
 * Every changed feed row is stamped, 500 to a version, and the feed floor is raised to the last, so every
 * client takes a new snapshot: no `place` or `track` row is sent after it.
 */
function copyTracks(sql: Sql, now: number): void {
  standIn(sql, now);
  const sessions = sql.exec<{ id: string; owner: string; role: string | null; created_at: number; last_active_at: number | null; summary: string; audience: string }>(
    "SELECT id, owner, role, created_at, last_active_at, summary, audience FROM session",
  );
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const places = new Map(sql.exec<OldPlace>("SELECT * FROM place").map((p) => [p.session_id, p]));
  const tracks = sql.exec<OldTrack>("SELECT * FROM track");
  // Rule 9: a start session that never ran a turn is not copied; the alarm removes it.
  const skipped = new Set(sessions.filter((s) => s.role === "start" && turnless(s.summary)).map((s) => s.id));
  /** Rule 1: the thread a track became, its agent's session (a stand-in for one that is gone, `standIn`). An empty track whose agent's session is gone became none. */
  const threadOf = new Map<string, string>();
  for (const t of tracks) if (byId.has(t.agent_session) && !skipped.has(t.agent_session)) threadOf.set(t.id, t.agent_session);
  const agentOf = new Map([...threadOf].map(([track, session]) => [session, track]));
  const trackOf = (id: string): string | null => {
    const track = places.get(id)?.track_id ?? null;
    return track !== null && threadOf.has(track) ? track : null;
  };

  // Rules 4 to 11: every thread's parent.
  const parent = new Map<string, string | null>();
  for (const s of sessions) {
    if (skipped.has(s.id) || agentOf.has(s.id)) continue;
    const place = places.get(s.id);
    const old = place?.parent_session ?? null;
    // Rules 7 and 9: a parent that is gone, or is a start session being removed, is no parent.
    const kept = old !== null && old !== s.id && byId.has(old) && !skipped.has(old) ? old : null;
    const track = trackOf(s.id);
    if (track !== null) {
      // Rules 5, 6, 11: it keeps a parent of its own track; otherwise it is under its track's thread (rule 4).
      parent.set(s.id, kept !== null && trackOf(kept) === track ? kept : threadOf.get(track)!);
    } else {
      // Rule 6: a person took it out of its parent's track, so it is not under a thread of that track.
      const moved = kept !== null && place !== undefined && place.placed_by.startsWith("user:") && (trackOf(kept) !== null || agentOf.has(kept));
      parent.set(s.id, moved ? null : kept);
    }
  }
  // A chain that returns to itself (never written by a shipped build) is cut at the thread found on it.
  for (const id of parent.keys()) {
    const seen = new Set<string>([id]);
    for (let at = parent.get(id) ?? null; at !== null; at = parent.get(at) ?? null) {
      if (seen.has(at)) {
        parent.set(id, null);
        break;
      }
      seen.add(at);
    }
  }

  const children = new Set([...parent.values()].filter((p): p is string => p !== null));
  const withResult = new Set(sql.exec<{ session_id: string }>("SELECT DISTINCT session_id FROM result").map((r) => r.session_id));
  const since = (id: string, top: boolean, at: number): number | null => (top && (children.has(id) || withResult.has(id)) ? at : null);

  for (const s of sessions) {
    if (skipped.has(s.id) || agentOf.has(s.id)) continue;
    const place = places.get(s.id);
    const up = parent.get(s.id) ?? null;
    if (place) {
      // Rule 21: the place's own columns, unchanged. Rule 8: a start session that ran a turn is an ordinary thread.
      sql.exec(
        `UPDATE session SET parent_session = ?, position = ?, placed_by = ?, done_at = ?, done_by = ?, outcome = ?, keep = ?, brought_back_at = ?, earlier_at = ?,
           thing_since = ?, role = NULL WHERE id = ?`,
        up,
        place.position,
        place.placed_by,
        place.done_at,
        place.done_by,
        place.outcome,
        place.keep,
        place.brought_back_at,
        place.earlier_at,
        since(s.id, up === null, s.created_at),
        s.id,
      );
    } else {
      // Rule 10: a session with no place is a top-level thread, in Earlier when it has been quiet for seven days.
      const quiet = (s.last_active_at ?? s.created_at) < now - MIGRATE_EARLIER_MS;
      sql.exec(
        "UPDATE session SET parent_session = ?, position = ?, placed_by = NULL, earlier_at = ?, thing_since = ?, role = NULL WHERE id = ?",
        up,
        s.created_at,
        quiet ? now : null,
        since(s.id, up === null, s.created_at),
        s.id,
      );
    }
  }

  // Rules 1 to 3: a track is the thread of its agent. Done only when no thread of it is open.
  for (const t of tracks) {
    const id = threadOf.get(t.id);
    if (id === undefined) continue;
    const open = sql.exec("SELECT 1 FROM place JOIN session ON session.id = place.session_id WHERE place.track_id = ? AND place.done_at IS NULL LIMIT 1", t.id).length > 0;
    const done = t.done_at !== null && !open ? t.done_at : null;
    sql.exec(
      `UPDATE session SET parent_session = NULL, position = ?, placed_by = ?, keep = ?, done_at = ?, outcome = ?, earlier_at = ?, thing_since = ?, was_track = ?,
         stand = ?, stand_at = ?, title = COALESCE(?, title), title_by = COALESCE(?, title_by), role = NULL WHERE id = ?`,
      t.position,
      t.created_by,
      t.keep,
      done,
      done !== null ? t.outcome : null,
      done !== null && !t.keep ? done : null,
      since(id, true, byId.get(id)!.created_at),
      t.id,
      // Rule 20: the stand stays the track's, for the clients that still read tracks.
      t.stand,
      t.stand !== null ? t.stand_at : null,
      t.name,
      t.name !== null ? t.name_by : null,
      id,
    );
  }

  // The feed: every row the copy changes takes a new version, 500 to a version.
  let version = sql.exec<{ version: number }>("SELECT version FROM meta WHERE k = 1")[0]!.version;
  let room = 0;
  const next = (): number => {
    if (room === 0) {
      version += 1;
      room = STAMP_BATCH;
    }
    room -= 1;
    return version;
  };
  for (const s of sessions) sql.exec("UPDATE session SET version = ? WHERE id = ?", next(), s.id);

  let made = 0;
  // Ids the routes accept (`isId`): 16 lowercase Crockford characters, here the instant and a count, so a step run twice mints the same.
  const b32 = (n: number, length: number): string => Array.from({ length }, (_, i) => "0123456789abcdefghjkmnpqrstvwxyz"[Math.floor(n / 32 ** (length - 1 - i)) % 32]).join("");
  const id = (prefix: string): string => `${prefix}_m${b32(now, 9)}${b32(made++, 6)}`;
  for (const place of places.values()) {
    const s = byId.get(place.session_id);
    if (!s || skipped.has(s.id)) continue;
    // Rule 12: an attention mark is an open need with no options, at the agent's last word.
    if (place.attention !== null && sql.exec("SELECT 1 FROM need WHERE session_id = ? AND state = 'open' LIMIT 1", s.id).length === 0) {
      let seq = 0;
      try {
        const summary = JSON.parse(s.summary) as { lastAgentSeq?: number; lastSeq?: number };
        seq = summary.lastAgentSeq ?? summary.lastSeq ?? 0;
      } catch {
        seq = 0;
      }
      sql.exec(
        "INSERT INTO need (id, session_id, what, state, at_seq, created_at, version, audience) VALUES (?, ?, ?, 'open', ?, ?, ?, ?)",
        id("nd"),
        s.id,
        place.attention,
        seq,
        now,
        next(),
        s.audience,
      );
      sql.exec("UPDATE session SET blocked = 1 WHERE id = ?", s.id);
    }
    // Rule 13: a ready mark its owner has not read is a note where it was raised. What was seen is not carried.
    if (place.ready_seq !== null) {
      const read = sql.exec<{ read_seq: number }>("SELECT read_seq FROM read WHERE member = ? AND session_id = ?", s.owner, s.id)[0]?.read_seq ?? 0;
      if (place.ready_seq > read && sql.exec("SELECT 1 FROM note WHERE session_id = ? AND at_seq = ? LIMIT 1", s.id, place.ready_seq).length === 0) {
        sql.exec(
          "INSERT INTO note (id, session_id, what, result_id, at_seq, created_at, version, audience) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          id("nt"),
          s.id,
          place.ready_what ?? "",
          place.ready_result,
          place.ready_seq,
          now,
          next(),
          s.audience,
        );
      }
    }
  }

  // Rules 15 to 18: the open proposals that name a track. A move into a track is marked `carried`: it was
  // offered when a track took any thread, so accepting it is not refused by the depth cap (mutations/proposal.ts).
  for (const p of sql.exec<{ id: string; kind: string; target: string; args: string | null }>("SELECT id, kind, target, args FROM proposal WHERE state = 'open'")) {
    if (p.kind === "wrap") {
      sql.exec("UPDATE proposal SET state = 'void', version = ? WHERE id = ?", next(), p.id);
    } else if (p.kind === "move") {
      let args: Record<string, unknown> = {};
      try {
        args = (JSON.parse(p.args ?? "{}") as Record<string, unknown> | null) ?? {};
      } catch {
        args = {};
      }
      const to = typeof args.trackId === "string" ? threadOf.get(args.trackId) : undefined;
      if (typeof args.trackId !== "string") continue;
      if (to === undefined) sql.exec("UPDATE proposal SET state = 'void', version = ? WHERE id = ?", next(), p.id);
      else sql.exec("UPDATE proposal SET args = ?, version = ? WHERE id = ?", JSON.stringify({ ...args, parent: to, carried: true }), next(), p.id);
    } else if (p.target.startsWith("trk_")) {
      const to = threadOf.get(p.target);
      if (to === undefined) sql.exec("UPDATE proposal SET state = 'void', version = ? WHERE id = ?", next(), p.id);
      else sql.exec("UPDATE proposal SET target = ?, version = ? WHERE id = ?", to, next(), p.id);
    }
  }

  // Rule 19: a track's Doc is its thread's. `track_id` stays the row's stored key (and its revisions'): nothing is renamed.
  for (const d of sql.exec<{ track_id: string }>("SELECT track_id FROM doc WHERE session_id IS NULL")) {
    sql.exec("UPDATE doc SET session_id = ?, version = ? WHERE track_id = ?", threadOf.get(d.track_id) ?? d.track_id, next(), d.track_id);
  }

  sql.exec("UPDATE meta SET version = ?, floor = ?, things = ?, things_at = ? WHERE k = 1", version, version, version, now);
  if (skipped.size > 0) alarms.set(sql, START_PURGE, 0);
}
