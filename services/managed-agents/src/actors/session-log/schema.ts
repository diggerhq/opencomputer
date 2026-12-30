// SessionLog's storage. `SCHEMA` is the tables production stores already have (work 084), applied
// as before on every start; `MIGRATIONS` are the tables of spec 35.2 after them. Never edit a step; add one.

import type { Sql } from "../../durable/sql.js";

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY,
  id TEXT NOT NULL,
  epoch INTEGER NOT NULL,
  turn_id TEXT,
  type TEXT NOT NULL,
  created_at TEXT NOT NULL,
  actor TEXT,
  data TEXT,
  blob TEXT
);
CREATE INDEX IF NOT EXISTS events_turn ON events (turn_id, seq);
CREATE TABLE IF NOT EXISTS turns (
  id TEXT PRIMARY KEY,
  seq INTEGER NOT NULL,
  status TEXT NOT NULL,
  data TEXT NOT NULL,
  usage TEXT
);
CREATE INDEX IF NOT EXISTS turns_seq ON turns (seq);
CREATE INDEX IF NOT EXISTS turns_status ON turns (status, seq);
CREATE TABLE IF NOT EXISTS asks (
  id TEXT PRIMARY KEY,
  seq INTEGER NOT NULL,
  status TEXT NOT NULL,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS asks_seq ON asks (seq);
CREATE INDEX IF NOT EXISTS asks_status ON asks (status, seq);
CREATE TABLE IF NOT EXISTS tools (
  call_id TEXT PRIMARY KEY,
  turn_id TEXT,
  seq INTEGER NOT NULL,
  data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS subagents (
  id TEXT PRIMARY KEY,
  seq INTEGER NOT NULL,
  end_seq INTEGER,
  created_at TEXT NOT NULL,
  status TEXT NOT NULL,
  result_seq INTEGER,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS subagents_running ON subagents (status, seq);
CREATE INDEX IF NOT EXISTS subagents_ended ON subagents (end_seq);
CREATE INDEX IF NOT EXISTS subagents_seq ON subagents (seq);
CREATE TABLE IF NOT EXISTS meta (
  k INTEGER PRIMARY KEY CHECK (k = 1),
  organization_id TEXT,
  session_id TEXT,
  log_epoch INTEGER NOT NULL,
  epoch_start_seq INTEGER NOT NULL,
  ack INTEGER NOT NULL,
  synced_at TEXT,
  state TEXT NOT NULL,
  summary TEXT NOT NULL
);
`;

/**
 * The inbox, the access the log holds (`agents`, spec 40.7: the session that started it and its
 * track's agent) and the occurrences waiting to go to Org, with `meta`'s added columns. One step
 * until the first deploy: the steps before it were folded in, as nothing had stored them yet.
 */
// A column added only when absent: a dev store that ran #1340 before main's `cause` and `call_id` steps holds
// `surface_id` at an earlier index, so these three steps meet stores in either order.
const hasColumn = (sql: Sql, table: string, column: string) => sql.exec("SELECT 1 FROM pragma_table_info(?) WHERE name = ?", table, column).length > 0;
const addColumn = (sql: Sql, table: string, column: string, type: string) => {
  if (!hasColumn(sql, table, column)) sql.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
};

export const MIGRATIONS: ((sql: Sql) => void)[] = [
  (sql) => {
    sql.exec(`CREATE TABLE inbox (n INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, kind TEXT NOT NULL,
      body TEXT NOT NULL, hash TEXT NOT NULL, "by" TEXT NOT NULL, actor TEXT NOT NULL, trace TEXT, at INTEGER NOT NULL,
      state TEXT NOT NULL, result TEXT, error TEXT, done_at INTEGER)`);
    sql.exec("CREATE INDEX inbox_state ON inbox (state, n)");
    sql.exec(`CREATE TABLE access (k INTEGER PRIMARY KEY CHECK (k = 1), owner TEXT NOT NULL, audience TEXT NOT NULL,
      writers TEXT NOT NULL, readers TEXT NOT NULL, machine TEXT NOT NULL, revision INTEGER NOT NULL, agents TEXT)`);
    sql.exec(`CREATE TABLE occ_pending (epoch INTEGER, seq INTEGER, kind TEXT NOT NULL, "by" TEXT, at INTEGER NOT NULL, PRIMARY KEY (epoch, seq))`);
    for (const column of ["revision", "watched_until", "slot_at", "agent_turns"]) sql.exec(`ALTER TABLE meta ADD COLUMN ${column} INTEGER`);
  },
  // Why a turn ran (design 026 5.7): on the entry that asked for it, and on the occurrence of its end.
  (sql) => {
    addColumn(sql, "inbox", "cause", "TEXT");
    addColumn(sql, "occ_pending", "cause", "TEXT");
  },
  // The call an event belongs to (`data.callId`), for the events read's `callId` (work 026, 6.4). Rows spilled to R2
  // before this step have none.
  (sql) => {
    if (hasColumn(sql, "events", "call_id")) return;
    sql.exec("ALTER TABLE events ADD COLUMN call_id TEXT");
    sql.exec("UPDATE events SET call_id = json_extract(data, '$.callId') WHERE data IS NOT NULL AND json_valid(data) AND json_type(data, '$.callId') = 'text'");
    sql.exec("CREATE INDEX events_call ON events (call_id, seq) WHERE call_id IS NOT NULL");
  },
  // Design 022 3.1: the surface each entry came from, and the surfaces whose row Org was owed (or holds) already.
  (sql) => {
    addColumn(sql, "inbox", "surface_id", "TEXT");
    sql.exec("CREATE TABLE IF NOT EXISTS surface (id TEXT PRIMARY KEY)");
  },
  // Design 027 5.3: the turn an occurrence is of, so Org knows a schedule's run by its end.
  (sql) => addColumn(sql, "occ_pending", "turn_id", "TEXT"),
  // Counts of turns with no person in them, for a limit since removed. Nothing reads them; the step stays, as steps are never taken back.
  (sql) => {
    addColumn(sql, "meta", "agent_day", "INTEGER");
    addColumn(sql, "meta", "agent_day_turns", "INTEGER");
    sql.exec("UPDATE meta SET agent_turns = 0");
  },
  // Design 028 5.4: whether the turn that completed said something, so Org judges a schedule's run by its own turn's end
  // and not by whichever turn is the thread's last by then.
  (sql) => addColumn(sql, "occ_pending", "said", "INTEGER"),
  // Design 028 6.2: an occurrence's words wait with it until Org holds them. `text`: a received message's input, a
  // turn's end's text, cut to FEED_TEXT_CHARS (`truncated`). `message_id`: of a received or withdrawn message.
  // `person_in`: of a turn's end, whether a person was in the turn. `ask`: of an ask's opening or close, the ask, as JSON. `error`: of a failed turn, its code and message, as JSON.
  (sql) => {
    addColumn(sql, "occ_pending", "text", "TEXT");
    addColumn(sql, "occ_pending", "truncated", "INTEGER");
    addColumn(sql, "occ_pending", "message_id", "TEXT");
    addColumn(sql, "occ_pending", "person_in", "INTEGER");
    addColumn(sql, "occ_pending", "ask", "TEXT");
    addColumn(sql, "occ_pending", "error", "TEXT");
  },
  // Design 028 4.1: whether the thread is a bot's self, held with the rest of Org's access row. Null in a row from before it.
  (sql) => addColumn(sql, "access", "bot", "INTEGER"),
  // Design 031 1: why a thread that acts as a published bot takes no message now; null where it does.
  (sql) => addColumn(sql, "access", "closed", "TEXT"),
  // Design 031 2: whether it acts as a published bot, which says who may read and stop it. Null in a row from before there were any.
  (sql) => addColumn(sql, "access", "published", "INTEGER"),
  // Design 031 3.2, of a published bot's messages: whether its route was the platform's models (`platform`), the event of
  // one steered into a running turn (`message_seq`), the turn that took it in (`turn_id`), and, of one run again after
  // that provider refused its turn for credits, the turn refused (`again_of`).
  (sql) => {
    addColumn(sql, "inbox", "platform", "INTEGER");
    addColumn(sql, "inbox", "message_seq", "INTEGER");
    addColumn(sql, "inbox", "turn_id", "TEXT");
    addColumn(sql, "inbox", "again_of", "TEXT");
  },
];
