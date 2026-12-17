// `undo { opId, resolution?, threads? }` (spec 19.3, 39).
//
// It applies the op's inverse if every field in the op's `fields` still has the value the op gave
// it, and every track the op made or removed is still so; otherwise it is `refused` `changed` with
// `would` (what a reversal would now do), and `resolution: 'force'` does it anyway. Where the
// reversal dissolves a track whose agent started threads (T8u), `threads: 'keep' | 'stop'` is the
// choice; without it, `refused` `choose_threads`. The reversal is itself an op, named `undo`.

import { parse } from "../parse-json.js";
import { readSession, readTrack } from "../records.js";
import type { Tx } from "../tx.js";
import { isMember } from "../who-may.js";
import type { Principal } from "../../../auth/principal.js";
import { byFor } from "./args.js";
import { readArea, readWork } from "../area-records.js";
import { writesWork } from "../who-may.js";
import { occurWork, oweTurn } from "./area-effects.js";
import { Changes, KEY as KEYS, type OpFields, type OpInverse, type Table, type Values } from "./changes.js";
import { readNotes, writeNotes } from "./notes.js";
import { endWork } from "./work-items.js";
import { applied, refuse, type MutationFn } from "./outcome.js";
import type { MutationName } from "./table.js";
import { deleteThread } from "./thread.js";

type OpRec = { id: string; name: string; args: string; inverse: string | null; fields: string; session_id: string | null; track_id: string | null; work_id: string | null; area_id: string | null; undone_by: string | null; audience: string };
type Plan = { fields: OpFields; inverse: OpInverse };


/** The decision an undone `work.decided` puts to its session (025, section 8.4). */
export const QUESTION_TEXT = (line: string): string => `You recorded this decision: "${line}". The person questions it. Say what it would take to change it, or raise an ask.`;

/**
 * Who may undo an op of areas and work: whoever may call its inverse. The owner of the area it is
 * in, or a writer of the work it is about.
 */
function mayUndo(tx: Tx, p: Principal, op: OpRec): boolean {
  if (!isMember(p)) return false;
  const w = op.work_id ? readWork(tx.sql, op.work_id) : null;
  if (w && writesWork(tx.sql, p, w)) return true;
  const a = readArea(tx.sql, op.area_id ?? w?.area_id ?? "");
  if (a) return a.owner === p.subject;
  return ownerOf(tx, op) === p.subject;
}

/** The op's fields and inverse in the one shape; `thread.rename` writes its own two-field form. */
function planOf(op: OpRec): Plan {
  const fields = parse<Record<string, unknown>>(op.fields, {});
  const inverse = parse<Record<string, unknown>>(op.inverse, {});
  if ("rows" in fields) return { fields: fields as OpFields, inverse: { rows: {}, ...(inverse as Partial<OpInverse>) } };
  const rk = `session:${op.session_id}`;
  return { fields: { rows: { [rk]: { title: fields.title ?? null, title_by: fields.title_by ?? null } } }, inverse: { rows: { [rk]: { title: inverse.title ?? null, title_by: inverse.titleBy ?? null } } } };
}

/** The member the op's row belongs to. */
function ownerOf(tx: Tx, op: OpRec): string | null {
  const s = op.session_id ? readSession(tx.sql, op.session_id) : null;
  if (s) return s.owner;
  const t = op.track_id ? readTrack(tx.sql, op.track_id) : null;
  if (t) return t.owner;
  return op.audience.startsWith("member:") ? op.audience.slice(7) : null;
}

const split = (rk: string): [Table, string] => {
  const i = rk.indexOf(":");
  return [rk.slice(0, i) as Table, rk.slice(i + 1)];
};

const same = (a: unknown, b: unknown): boolean => (a ?? null) === (b ?? null);

/** Where the rows are not as the op left them: `{ row, column, now, op, back }`. */
function drift(tx: Tx, plan: Plan): Values[] {
  const out: Values[] = [];
  for (const [rk, values] of Object.entries(plan.fields.rows)) {
    const [table, key] = split(rk);
    const row = tx.sql.exec<Values>(`SELECT * FROM ${table} WHERE ${KEYS[table]} = ?`, key)[0];
    for (const [column, value] of Object.entries(values)) {
      const now = row ? (row[column] ?? null) : undefined;
      if (!same(now, value)) out.push({ row: rk, column, now: now === undefined ? "gone" : now, op: value, back: plan.inverse.rows[rk]?.[column] ?? null });
    }
  }
  for (const [tid, state] of Object.entries(plan.fields.tracks ?? {})) {
    const there = readTrack(tx.sql, tid) !== null;
    if (there !== (state === "present")) out.push({ row: `track:${tid}`, column: "exists", now: there, op: state === "present", back: state !== "present" });
  }
  return out;
}

const undo: MutationFn = (tx, p: Principal, args) => {
  const { opId, resolution, threads } = args;
  if (typeof opId !== "string" || !/^op_[0-9A-Za-z]{4,40}$/.test(opId)) return refuse("invalid_request", "opId");
  if (resolution !== undefined && resolution !== null && resolution !== "force") return refuse("invalid_request", "resolution");
  if (threads !== undefined && threads !== null && threads !== "keep" && threads !== "stop") return refuse("invalid_request", "threads");
  const op = tx.sql.exec<OpRec>("SELECT * FROM op WHERE id = ?", opId)[0];
  if (!op) return refuse("not_found");
  const plan = planOf(op);
  // An op of areas and work (`v: 2`): its own authorization, `no_inverse`, and `conflict` for rows that moved on.
  const v2 = plan.fields.v === 2;
  if (p.kind !== "platform" && !(v2 ? mayUndo(tx, p, op) : isMember(p) && ownerOf(tx, op) === p.subject)) return refuse("not_found");
  if (op.undone_by !== null) return refuse("refused", "undone");
  if (v2 && op.inverse === null) return refuse("refused", "no_inverse");
  // A merge is undone on GitHub, by `result.revert`.
  if (op.name === "result.merge" || op.name === "result.revert") return refuse("refused", "on_github");

  const changed = drift(tx, plan);
  if (plan.inverse.notes) {
    // Notes saved again since: the undo would write over that save.
    const rev = parse<{ rev?: number }>(op.args, {}).rev;
    const now = readNotes(tx, plan.inverse.notes.areaId).rev;
    if (rev !== undefined && now !== rev) changed.push({ row: `notes:${plan.inverse.notes.areaId}`, column: "rev", now, op: rev, back: null });
  }
  if (changed.length > 0 && resolution !== "force") return v2 ? refuse("conflict", "conflict", { would: changed }) : refuse("refused", "changed", { would: changed });

  // T8u: the threads the track's agent started, in a track this reversal dissolves.
  const started: string[] = [];
  for (const tid of plan.inverse.dissolve ?? []) {
    const t = readTrack(tx.sql, tid);
    if (!t) continue;
    for (const r of tx.sql.exec<{ session_id: string }>("SELECT session_id FROM place WHERE track_id = ? AND parent_session = ?", tid, t.agent_session)) started.push(r.session_id);
  }
  if (started.length > 0 && !threads) return refuse("refused", "choose_threads", { threads: started });

  const by = byFor(p, args);
  if (threads === "stop") {
    for (const sid of started) {
      const s = readSession(tx.sql, sid);
      if (s) deleteThread(tx, by, s, tx.sql.exec<never>("SELECT * FROM place WHERE session_id = ?", sid)[0] ?? null);
    }
  }
  const ch = new Changes(tx, by);
  for (const snap of plan.inverse.restore ?? []) ch.restore(snap);
  for (const [rk, values] of Object.entries(plan.inverse.rows)) {
    const [table, key] = split(rk);
    ch.set(table, key, values);
  }
  for (const tid of plan.inverse.dissolve ?? []) ch.dissolve(tid, "keep");
  // Areas and work: an area the op made is archived, work it started is dropped, notes are as they were.
  for (const id of plan.inverse.archive ?? []) if (readArea(tx.sql, id)?.archived_at === null) ch.set("area", id, { archived_at: tx.now });
  for (const id of plan.inverse.drop ?? []) {
    const w = readWork(tx.sql, id);
    if (w && w.ended_at === null) endWork(tx, ch, w, "dropped", null);
  }
  let notes: OpInverse["notes"];
  let rev: number | undefined;
  if (plan.inverse.notes) {
    const a = readArea(tx.sql, plan.inverse.notes.areaId);
    if (a) {
      const was = readNotes(tx, a.id);
      notes = { areaId: a.id, text: was.text, spans: was.spans };
      rev = writeNotes(tx, a, plan.inverse.notes.text, plan.inverse.notes.spans, by);
    }
  }
  if (plan.inverse.question) {
    // Nothing is changed: the session is asked about its decision, by the person.
    const w = readWork(tx.sql, plan.inverse.question.workId);
    if (w && readSession(tx.sql, w.session_id)) oweTurn(tx, w.session_id, QUESTION_TEXT(plan.inverse.question.line), p.kind === "platform" ? undefined : p);
  }
  if (v2) {
    for (const [rk, values] of Object.entries(plan.inverse.rows)) {
      const [table, key] = split(rk);
      if (table !== "work") continue;
      const w = readWork(tx.sql, key);
      if (!w) continue;
      // The work's session follows its work (`archived`), and what happened is said as it would be done directly.
      if (readSession(tx.sql, w.session_id)) tx.stamp("session", w.session_id);
      if (("ended_at" in values && values.ended_at === null) || ("finished_at" in values && values.finished_at === null)) occurWork(tx, w, "work.reopened", by);
      else if ("area_id" in values) occurWork(tx, w, "work.moved", by);
    }
  }

  tx.sql.exec("UPDATE op SET undone_by = ? WHERE id = ?", by, op.id);
  tx.stamp("op", op.id);
  // Undoing an undo makes the first op undoable again.
  if (op.name === "undo") {
    const first = parse<{ opId?: string }>(op.args, {}).opId;
    if (first && tx.sql.exec("UPDATE op SET undone_by = NULL WHERE id = ? RETURNING id", first).length > 0) tx.stamp("op", first);
  }
  const sessionId = op.session_id && readSession(tx.sql, op.session_id) ? op.session_id : null;
  if (v2) {
    const id = ch.areaOp({
      name: "undo",
      args: { opId: op.id, resolution: resolution ?? null, ...(rev === undefined ? {} : { rev }) },
      sessionId,
      workId: op.work_id,
      areaId: op.area_id,
      audience: op.audience,
      // A questioned decision is not un-questioned.
      inverse: plan.inverse.question ? null : notes ? { notes } : {},
      person: true,
    });
    return applied({ op: id });
  }
  const id = ch.op({ name: "undo", args: { opId: op.id, resolution: resolution ?? null, threads: threads ?? null }, sessionId, trackId: op.track_id, audience: op.audience });
  return applied({ op: id });
};

export const UNDO_MUTATIONS = { undo } satisfies Partial<Record<MutationName, MutationFn>>;
