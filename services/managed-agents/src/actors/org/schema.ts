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
import { areasStep } from "./schema-step6.js";

/** The tables whose rows are in the feed, each with its key columns. `id` in a feed row is the last of them. */
export const FEED_TABLES = {
  session: ["id"],
  place: ["session_id"],
  track: ["id"],
  result: ["id"],
  proposal: ["id"],
  doc: ["track_id"],
  read: ["member", "session_id"],
  pref: ["member", "key"],
  machine: ["id"],
  op: ["id"],
  // Areas and work (design 025, section 8.5). Their tables are step 6's (schema-step6.ts).
  area: ["id"],
  work: ["id"],
  ask: ["id"],
  seen: ["member", "subject"],
  notes: ["area_id"],
} as const satisfies Record<string, readonly string[]>;
export type FeedTable = keyof typeof FEED_TABLES;
export const FEED_KINDS = Object.keys(FEED_TABLES) as FeedTable[];
/** The feed tables the first step makes, with their feed indexes; those added since are made, and indexed, by their own step. */
const FIRST_FEED_KINDS: readonly FeedTable[] = ["session", "place", "track", "result", "proposal", "doc", "read", "pref", "machine", "op"];

/** How a stored column is sent in a feed row: a time (ms) as an ISO string, 0 or 1 as a boolean, JSON text parsed. */
export type ColumnCodec = "time" | "bool" | "json";

/**
 * Each feed table's columns that are not sent as stored, with their codec (`feedRow` reads it). A column
 * not named is sent as it is. A new column that is a time, a boolean or JSON is declared here.
 * `session` has none: its row is made by `sessionRow`, from its columns and the stored summary.
 */
export const FEED_CODECS: Record<FeedTable, Readonly<Record<string, ColumnCodec>>> = {
  session: {},
  place: { done_at: "time", brought_back_at: "time", earlier_at: "time", keep: "bool" },
  track: { former_names: "json", stand_at: "time", keep: "bool", done_at: "time" },
  // `created_at` is step 6's (025 section 8.2); a time like every other, so a result's row says when it was made.
  result: { state_at: "time", meta: "json", pull: "json", created_at: "time" },
  proposal: { args: "json" },
  doc: { spans: "json" },
  read: {},
  pref: { value: "json" },
  machine: {},
  op: { at: "time", args: "json", inverse: "json", fields: "json" },
  area: { is_default: "bool", archived_at: "time", created_at: "time" },
  work: { hear_next_at: "time", wait_at: "time", wait: "json", state_at: "time", finished_at: "time", ended_at: "time", keep: "bool", lapsed_at: "time", created_at: "time" },
  ask: { options: "json", answer: "json", opened_at: "time", closed_at: "time" },
  seen: { at: "time", prev_at: "time" },
  notes: { spans: "json" },
};

/**
 * What ties a feed table's rows to a session or to a person, by column; neither when absent.
 * `session`: the column naming the session whose audience the row has, so the row moves with it when
 * the session's access changes (`setAccess`). A `read` names a session and is its reader's: not tied.
 * `owner`: the column naming the person who owns the row, re-keyed when a Slack person becomes a
 * member (`linkPerson`, which also moves every row of their audience, whatever its table).
 * A new feed table declares its ties here, or it does not follow those moves.
 */
export const FEED_TIES: Record<FeedTable, { readonly session?: string; readonly owner?: string }> = {
  session: { session: "id", owner: "owner" },
  place: { session: "session_id" },
  track: { owner: "owner" },
  result: { session: "session_id" },
  proposal: { session: "target" },
  doc: {},
  read: {},
  pref: {},
  machine: {},
  op: { session: "session_id" },
  // An area's rows are its owner's (`linkAreas` re-keys them); a work and an ask about work have their session's audience.
  area: { owner: "owner" },
  work: { session: "session_id" },
  ask: { session: "session_id" },
  seen: {},
  notes: {},
};

/** The column a feed row's `id` is: the last of the table's key columns. */
export const feedKey = (table: FeedTable): string => {
  const keys = FEED_TABLES[table] as readonly string[];
  return keys[keys.length - 1]!;
};

const FEED = "version INTEGER NOT NULL, audience TEXT NOT NULL";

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
  ...FIRST_FEED_KINDS.map((table) => `CREATE INDEX ${table}_feed ON ${table} (version, audience)`),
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
  // Areas and work (design 025, section 8.2; work 171, section 4.2): the new tables and columns, and the copy
  // of tracks, threads and proposals into them (schema-step6.ts). It adds and copies; it drops and rewrites nothing.
  (sql) => areasStep(sql),
];

/** `meta.ci` (work 168); only when missing, so `normaliseFolded` may run it too. */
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

/** The attachment table (step 3); `IF NOT EXISTS` so `normaliseFolded` gives it to a store whose count skipped the step. */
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

/** The columns of an agent's files (step 4); each only when missing, so `normaliseFolded` may run it too. */
function addAgentFiles(sql: Sql): void {
  const have = new Set(sql.exec<{ name: string }>("PRAGMA table_info(attachment)").map((column) => column.name));
  for (const column of ["author", "external", "event_id", "note", "slack_file_id", "slack_message_ts"]) {
    if (!have.has(column)) sql.exec(`ALTER TABLE attachment ADD COLUMN ${column} TEXT`);
  }
  sql.exec("CREATE INDEX IF NOT EXISTS attachment_slack_file ON attachment (slack_file_id) WHERE slack_file_id IS NOT NULL");
  sql.exec("CREATE INDEX IF NOT EXISTS attachment_slack_message ON attachment (slack_message_ts) WHERE slack_message_ts IS NOT NULL");
}

/** The number of steps a store that is not folded counts once `normaliseFolded` has run: the steps there were when the rule was written. Not `STEPS.length`. */
export const FOLDED_STEPS = 5;

/**
 * A store whose steps ran before they were folded into one (a development stack deployed between the
 * two) counts more steps applied (6 or 8) than the five it has had, so `migrate` would skip a step
 * added since. Called before `migrate`: such a store is given what the five steps hold and it may
 * lack (the `meta.slack_access_default` column and the carry-over the last folded steps held, when it
 * stopped before them; `result.pull`, the attachment table and its columns, `meta.ci`), and its
 * count is set to five. A folded store is one that counts more than five and has no `area` table:
 * the table a sixth step makes, so six is an honest count once that step exists. A no-op on every
 * other store. True when it normalised one (the caller logs `org.folded_normalised`).
 *
 * A compatibility path: deleted when `org.folded_normalised` has not been logged in any environment for 30 days.
 */
export function normaliseFolded(sql: Sql): boolean {
  const has = (table: string): boolean => sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", table).length > 0;
  // A store never migrated has no count.
  if (!has("_migrations")) return false;
  const applied = sql.exec<{ applied: number }>("SELECT applied FROM _migrations WHERE k = 1")[0]?.applied ?? 0;
  if (applied <= FOLDED_STEPS || has("area")) return false;
  sql.transaction(() => {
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
    sql.exec("UPDATE _migrations SET applied = ? WHERE k = 1", FOLDED_STEPS);
  });
  return true;
}
