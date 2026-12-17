// Org's sixth schema step (work 171, section 4.2): the tables, columns and indexes of areas and work
// (design 025, section 8.2), and the copy of what a store holds into them (areas-copy.ts).
//
// It adds and copies, nothing else. `place`, `proposal`, `track`, `doc`, `doc_rev`, `session.role`,
// `session.blocked`, `op.inverse` and `op.track_id` are left as they were, so the build before this
// one still opens the store and reads what it read (work 171, section 4.7). Every statement is
// written to be run again: a table and an index only when missing, a column only when missing, the
// copy keyed on id.
//
// Beyond 025's columns, on `meta`: `areas_at`, the instant the step ran (null on a store that held
// nothing: nothing in it is from before); `areas_carried`, 1 once the `areasCarry` alarm has finished
// (areas-carry.ts); `areas_carry_after`, how far that alarm has sent access.

import type { Sql } from "../../durable/sql.js";
import { alarms } from "../../durable/alarms.js";
import { copyToAreas } from "./areas-copy.js";

/** The one-shot alarm purpose the step arms (work 171, section 4.3). Org's `alarm()` maps it to `areasCarry`. */
export const AREAS_CARRY = "areasCarry";

const FEED = "version INTEGER NOT NULL, audience TEXT NOT NULL";

const TABLES = [
  `CREATE TABLE IF NOT EXISTS area (id TEXT PRIMARY KEY, owner TEXT NOT NULL,
     name TEXT NOT NULL, name_by TEXT,
     held_to TEXT, held_by TEXT,
     instructions TEXT NOT NULL DEFAULT '',
     session_id TEXT UNIQUE,
     is_default INTEGER NOT NULL DEFAULT 0,
     archived_at INTEGER, created_at INTEGER NOT NULL, ${FEED})`,
  `CREATE UNIQUE INDEX IF NOT EXISTS area_default ON area (owner) WHERE is_default = 1`,
  `CREATE INDEX IF NOT EXISTS area_owner ON area (owner)`,
  `CREATE INDEX IF NOT EXISTS area_feed ON area (version, audience)`,

  `CREATE TABLE IF NOT EXISTS work (id TEXT PRIMARY KEY, area_id TEXT NOT NULL,
     placed_by TEXT,
     session_id TEXT NOT NULL UNIQUE,
     title TEXT, title_by TEXT,
     aim TEXT, stands TEXT, next TEXT,
     hear_next_at INTEGER,
     wait_at INTEGER,
     wait TEXT,
     measure_done INTEGER, measure_of INTEGER,
     phase TEXT CHECK (phase IN ('working_out', 'doing')),
     state_at INTEGER,
     finished_at INTEGER, finish_line TEXT,
     finish_result TEXT,
     ended_at INTEGER, ended_as TEXT CHECK (ended_as IN ('done', 'dropped')),
     keep INTEGER NOT NULL DEFAULT 0,
     lapsed_at INTEGER,
     position INTEGER NOT NULL,
     created_at INTEGER NOT NULL, created_by TEXT NOT NULL, ${FEED})`,
  `CREATE INDEX IF NOT EXISTS work_area ON work (area_id, position)`,
  `CREATE INDEX IF NOT EXISTS work_hear ON work (hear_next_at) WHERE ended_at IS NULL AND hear_next_at IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS work_wait ON work (wait_at) WHERE ended_at IS NULL AND wait_at IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS work_feed ON work (version, audience)`,

  `CREATE TABLE IF NOT EXISTS ask (id TEXT PRIMARY KEY,
     work_id TEXT, area_id TEXT,
     session_id TEXT NOT NULL,
     for_member TEXT NOT NULL,
     by TEXT NOT NULL,
     source TEXT NOT NULL CHECK (source IN ('agent', 'product')),
     kind TEXT NOT NULL CHECK (kind IN ('choose', 'approve', 'provide', 'look', 'attention')),
     cause TEXT CHECK (cause IN ('failed', 'machine_gone', 'quiet', 'stalled', 'turns_refused')),
     cause_key TEXT,
     line TEXT NOT NULL,
     why TEXT NOT NULL,
     options TEXT NOT NULL DEFAULT '[]',
     accepts TEXT CHECK (accepts IN ('text', 'file')),
     look TEXT,
     recommend TEXT,
     if_left TEXT NOT NULL,
     due_at INTEGER,
     quiet INTEGER NOT NULL DEFAULT 0,
     state TEXT NOT NULL CHECK (state IN ('open', 'answered', 'defaulted', 'withdrawn', 'void')),
     answer TEXT, answered_by TEXT,
     void_reason TEXT,
     opened_at INTEGER NOT NULL, closed_at INTEGER, ${FEED},
     -- Exactly one of the two. SQLite takes a table's constraints after its columns, so it is here and not beside them as 025 writes it.
     CHECK ((work_id IS NULL) <> (area_id IS NULL)))`,
  `CREATE INDEX IF NOT EXISTS ask_work ON ask (work_id)`,
  `CREATE INDEX IF NOT EXISTS ask_area ON ask (area_id) WHERE area_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS ask_session ON ask (session_id)`,
  `CREATE INDEX IF NOT EXISTS ask_for ON ask (for_member, state)`,
  `CREATE INDEX IF NOT EXISTS ask_due ON ask (due_at) WHERE state = 'open' AND due_at IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS ask_feed ON ask (version, audience)`,

  `CREATE TABLE IF NOT EXISTS seen (member TEXT, subject TEXT,
     at INTEGER NOT NULL,
     prev_at INTEGER,
     ${FEED}, PRIMARY KEY (member, subject))`,
  `CREATE INDEX IF NOT EXISTS seen_feed ON seen (version, audience)`,

  `CREATE TABLE IF NOT EXISTS notes (area_id TEXT PRIMARY KEY, rev INTEGER NOT NULL, text TEXT NOT NULL, spans TEXT NOT NULL, ${FEED})`,
  `CREATE TABLE IF NOT EXISTS notes_rev (area_id TEXT, rev INTEGER, by TEXT NOT NULL, at INTEGER NOT NULL, text TEXT NOT NULL,
     PRIMARY KEY (area_id, rev))`,
  `CREATE INDEX IF NOT EXISTS notes_feed ON notes (version, audience)`,
];

/** The columns added to tables there already were, each with its type; added only when missing. */
const COLUMNS: Record<string, [name: string, type: string][]> = {
  session: [
    ["work_id", "TEXT"],
    ["parent_session", "TEXT"],
    ["closed_at", "INTEGER"],
  ],
  result: [["created_at", "INTEGER"]],
  op: [
    ["work_id", "TEXT"],
    ["area_id", "TEXT"],
    ["cause_session", "TEXT"],
    ["cause_turn", "TEXT"],
    ["cause_ask", "TEXT"],
    ["why", "TEXT"],
    ["unasked", "INTEGER NOT NULL DEFAULT 0"],
  ],
  occurrence: [
    ["work_id", "TEXT"],
    ["area_id", "TEXT"],
    ["ask_id", "TEXT"],
  ],
  meta: [
    ["areas_at", "INTEGER"],
    ["areas_carried", "INTEGER NOT NULL DEFAULT 0"],
    ["areas_carry_after", "TEXT"],
  ],
};

/** The indexes on the added columns; made after them. */
const INDEXES = [
  `CREATE INDEX IF NOT EXISTS session_work ON session (work_id) WHERE work_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS session_parent ON session (parent_session) WHERE parent_session IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS op_work ON op (work_id)`,
  `CREATE INDEX IF NOT EXISTS op_cause ON op (cause_session, cause_turn)`,
  `CREATE INDEX IF NOT EXISTS op_cause_ask ON op (cause_ask) WHERE cause_ask IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS op_unasked ON op (at) WHERE unasked = 1 AND undone_by IS NULL`,
  `CREATE INDEX IF NOT EXISTS occurrence_work ON occurrence (work_id, n)`,
  `CREATE INDEX IF NOT EXISTS occurrence_session ON occurrence (session_id, n)`,
];

/** Whether the store has the `area` table: what tells a store step 6 has run on from one it has not. */
export const hasAreas = (sql: Sql): boolean => sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'area'").length > 0;

/** The tables, columns and indexes of 025 section 8.2. It adds only, and only what is missing. */
export function addAreas(sql: Sql): void {
  for (const statement of TABLES) sql.exec(statement);
  for (const [table, columns] of Object.entries(COLUMNS)) {
    const have = new Set(sql.exec<{ name: string }>(`PRAGMA table_info(${table})`).map((column) => column.name));
    for (const [name, type] of columns) if (!have.has(name)) sql.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
  }
  for (const statement of INDEXES) sql.exec(statement);
}

/**
 * Step 6: add, copy, record the instant and arm `areasCarry`. `migrate` runs it in one transaction
 * with the count. Run on its own output it writes nothing: the copy keys on id, the instant is
 * recorded once, and the alarm is armed only while the carry has not finished.
 */
export function areasStep(sql: Sql, now: number = Date.now()): void {
  addAreas(sql);
  const copied = copyToAreas(sql, now);
  // The instant, once, and only where something is from before it: a store made empty has no "before".
  if (copied.held) sql.exec("UPDATE meta SET areas_at = ? WHERE k = 1 AND areas_at IS NULL", now);
  if (sql.exec<{ carried: number }>("SELECT areas_carried AS carried FROM meta WHERE k = 1")[0]?.carried !== 1) alarms.set(sql, AREAS_CARRY, 0);
}
