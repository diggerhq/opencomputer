// `undo { opId, resolution? }` (spec 19.3, 39; design 026 5.4).
//
// It applies the op's inverse if every field in the op's `fields` still has the value the op gave
// it, or already the value the inverse gives it; otherwise it is `refused` `changed` with `would` (what a reversal would now do), and
// `resolution: 'force'` does it anyway, and `'rest'` leaves the rows changed since as they are and puts the others back. The reversal is itself an op, named `undo`. An op from
// before threads had parents (work 174 5.1 rule 23) has no inverse over today's rows: `no_inverse`.

import { actorOwner, correction, nameOf } from "../actor.js";
import { isPerson } from "../audience.js";
import { endedForGood, privateRows } from "../bot-state.js";
import { conversationFree, follow, isSelf, personKey } from "../conversations.js";
import { parse } from "../parse-json.js";
import { placeRefusal } from "../placement.js";
import { isConversation, readSession } from "../records.js";
import type { Tx } from "../tx.js";
import { holdsSession, isMember } from "../who-may.js";
import type { Principal } from "../../../auth/principal.js";
import { readSchedule } from "../schedule-rows.js";
import { byFor } from "./args.js";
import { Changes, TABLES, type OpFields, type OpInverse, type Table, type Values } from "./changes.js";
import { applied, refuse, type MutationFn } from "./outcome.js";
import { overLimit } from "./schedule.js";
import type { MutationName } from "./table.js";

type OpRec = { id: string; by: string; name: string; args: string; inverse: string | null; fields: string; session_id: string | null; undone_by: string | null; version: number; audience: string };
type Plan = { fields: OpFields; inverse: OpInverse };

/** The op's fields and inverse in the one shape; `thread.rename` writes its own two-field form. */
function planOf(op: OpRec): Plan {
  const fields = parse<Record<string, unknown>>(op.fields, {});
  const inverse = parse<Record<string, unknown>>(op.inverse, {});
  if ("rows" in fields) return { fields: fields as OpFields, inverse: { rows: (inverse as Partial<OpInverse>).rows ?? {} } };
  const rk = `session:${op.session_id}`;
  return { fields: { rows: { [rk]: { title: fields.title ?? null, title_by: fields.title_by ?? null } } }, inverse: { rows: { [rk]: { title: inverse.title ?? null, title_by: inverse.titleBy ?? null } } } };
}

/** Whether what was done is `p`'s to take back: they hold the thread it was done to, as they had to for doing it. */
function theirsToUndo(tx: Tx, p: Principal, op: OpRec): boolean {
  const s = op.session_id ? readSession(tx.sql, op.session_id) : null;
  return s ? holdsSession(tx.sql, p, s) : isMember(p) && op.audience === `member:${p.subject}`;
}

const split = (rk: string): [Table, string] => {
  const i = rk.indexOf(":");
  return [rk.slice(0, i) as Table, rk.slice(i + 1)];
};

/** What of a conversation follows from its bot. */
const OF_ITS_BOT = ["audience", "writers", "done_at"];

const same = (a: unknown, b: unknown): boolean => (a ?? null) === (b ?? null);

/** Where the rows are not as the op left them: `{ row, column, now, op, back }`. */
function drift(tx: Tx, plan: Plan, left: ReadonlySet<string>): Values[] {
  const out: Values[] = [];
  for (const [rk, values] of Object.entries(plan.fields.rows)) {
    if (left.has(rk)) continue;
    const [table, key] = split(rk);
    const row = tx.sql.exec<Values>(`SELECT * FROM ${table} WHERE id = ?`, key)[0];
    for (const [column, value] of Object.entries(values)) {
      const now = row ? (row[column] ?? null) : undefined;
      const back = plan.inverse.rows[rk]?.[column] ?? null;
      // Already where the reversal would put it (a rule took a Done thread out of Earlier when its
      // interrupted turn ended): nothing of anyone's is lost by going back.
      if (now !== undefined && same(now, back)) continue;
      if (!same(now, value)) out.push({ row: rk, column, now: now === undefined ? "gone" : now, op: value, back });
    }
  }
  return out;
}

type Undone = { items?: { thread: string; under?: string | null; title?: string; earlier?: boolean; done?: boolean }[] };
/** A `work.edit` as its actor is told that it was undone. */
function undone(tx: Tx, { items = [] }: Undone): string {
  const named = (id: string) => {
    const s = readSession(tx.sql, id);
    return s ? `${id} "${nameOf(s).slice(0, 60)}"` : id;
  };
  const said = items.map((i) => {
    if (i.under !== undefined) return `${named(i.thread)} moved ${i.under === null ? "to the top level" : `under ${named(i.under)}`}`;
    if (i.title !== undefined) return `${i.thread} renamed to "${i.title.slice(0, 60)}"`;
    if (i.earlier !== undefined) return `${named(i.thread)} ${i.earlier ? "put in" : "brought back from"} Earlier`;
    return `${named(i.thread)} opened again`;
  });
  return said.join("; ");
}

const undo: MutationFn = (tx, p: Principal, args) => {
  const { opId, resolution } = args;
  if (typeof opId !== "string" || !/^op_[0-9A-Za-z]{4,40}$/.test(opId)) return refuse("invalid_request", "opId");
  if (resolution !== undefined && resolution !== null && resolution !== "force" && resolution !== "rest") return refuse("invalid_request", "resolution");
  const op = tx.sql.exec<OpRec>("SELECT * FROM op WHERE id = ?", opId)[0];
  if (!op) return refuse("not_found");
  if (p.kind !== "platform" && !theirsToUndo(tx, p, op)) return refuse("not_found");
  if (op.undone_by !== null) return refuse("refused", "undone");
  // A merge is undone on GitHub, by `result.revert`.
  if (op.name === "result.merge" || op.name === "result.revert") return refuse("refused", "on_github");

  // A run cannot be taken back.
  if (op.name === "schedule.fire") return refuse("refused", "no_inverse");
  // Bots made private when they got a state (bot-state.ts `privateBots`): a bot is not shared again.
  if (op.name === "thread.writers" && op.inverse === null) return refuse("refused", "no_inverse");
  // Where a message went is corrected by `route.correct`: what was delivered has no inverse over the rows.
  if (op.name === "route") return refuse("refused", "no_inverse");

  const things = tx.sql.exec<{ things: number | null }>("SELECT things FROM meta WHERE k = 1")[0]?.things ?? 0;
  const plan = planOf(op);
  const rows = [...Object.keys(plan.fields.rows), ...Object.keys(plan.inverse.rows)];
  if (op.version <= things || rows.some((rk) => !TABLES.has(split(rk)[0]))) return refuse("refused", "no_inverse");

  // A conversation's writers and whether it is ended are its bot's (design 028 3.4, 5.1), at Undo too: only an op that
  // wrote its bot puts them back, and a bot's op puts back only the threads that are its conversations now. Judged as the rows are
  // before anything is put back.
  const asBot = new Set(plan.fields.conversations ?? []);
  const left = new Set<string>();
  const taken: Values[] = [];
  for (const [rk, values] of Object.entries(plan.inverse.rows)) {
    const [table, key] = split(rk);
    const s = table === "session" ? readSession(tx.sql, key) : null;
    const conversation = s !== null && isConversation(tx.sql, s);
    // What the op wrote to a conversation of a bot it wrote: that thread is gone, or no conversation of that bot any more.
    if (asBot.has(key)) (conversation && `session:${s.parent_session}` in plan.inverse.rows) || left.add(rk);
    // An op of the thread's own, from when it was no conversation: drifted, and never forced.
    else if (conversation && OF_ITS_BOT.some((c) => c in values)) {
      left.add(rk);
      taken.push({ row: rk, column: OF_ITS_BOT.find((c) => c in values), now: "conversation", op: null, back: null });
    }
  }
  const changed = [...drift(tx, plan, left), ...taken];
  const theirs = new Set([...left, ...(resolution === "rest" ? changed.map((c) => c.row as string) : [])]);
  // Where a bot's own row is left as it is, so is what the op wrote to its conversations because of it.
  for (const id of asBot) if (theirs.has(`session:${readSession(tx.sql, id)?.parent_session}`)) theirs.add(`session:${id}`);
  // And where a conversation's row is left, or that of a thread that was one, so is what the op closed or opened on it.
  for (const rk of Object.keys(plan.inverse.rows)) {
    const [table, key] = split(rk);
    const on = table === "session" || table === "arrangement" ? null : tx.sql.exec<{ sid: string | null }>(`SELECT ${table === "proposal" ? "target" : "session_id"} AS sid FROM ${table} WHERE id = ?`, key)[0]?.sid;
    const s = on && theirs.has(`session:${on}`) ? readSession(tx.sql, on) : null;
    if (s && (asBot.has(s.id) || isConversation(tx.sql, s))) theirs.add(rk);
  }
  const inverse = Object.entries(plan.inverse.rows).filter(([rk]) => !theirs.has(rk));
  if (changed.length > 0 && resolution !== "force" && !(resolution === "rest" && inverse.length > 0)) return refuse("refused", "changed", { would: changed });
  if (taken.length > 0 && inverse.length === 0) return refuse("refused", "changed", { would: changed });

  // A published bot that was ended is not opened again, nor anything beneath it (design 031 1).
  for (const [rk, values] of inverse) {
    const s = split(rk)[0] === "session" && values.done_at === null ? readSession(tx.sql, split(rk)[1]) : null;
    if (s && s.done_at !== null && endedForGood(tx.sql, s)) return refuse("refused", "bot_ended");
  }

  const by = byFor(p, args);
  const ch = new Changes(tx, by);
  // Every thread that goes back under another leaves its place first: two that had changed places would else be under each other on the way.
  for (const [rk, values] of inverse) if (split(rk)[0] === "session" && typeof values.parent_session === "string") ch.set("session", split(rk)[1], { parent_session: null });
  // Schedules last: whether one runs again depends on its thread being open.
  inverse.sort(([a], [b]) => Number(a.startsWith("schedule:")) - Number(b.startsWith("schedule:")));
  for (const [rk, values] of inverse) {
    const [table, key] = split(rk);
    const back = { ...values };
    // A thread a person opens again by Undo, whoever ended it, is as if by Reopen: no agent or rule ends it again (thread.ts `notForAgent`, schedule-result.ts).
    if (table === "session" && back.done_at === null && isPerson(by) && (readSession(tx.sql, key)?.done_at ?? null) !== null) back.brought_back_at = tx.now;
    // Nor does an agent set again whether a thread is a bot where a person took that back.
    if (table === "session" && back.bot !== undefined && isPerson(by)) back.bot_by = by;
    if (table === "session" && typeof back.parent_session === "string") {
      // Where it was may be gone, or under it by now, or it was made a bot since, or its id is another thread's that
      // does not act as this one does: then it goes to the top level, which beneath a published bot is the bot (design 031 2).
      const top = readSession(tx.sql, key)?.subject?.slice("bot:".length) ?? null;
      const no = placeRefusal(tx.sql, key, back.parent_session);
      if (!readSession(tx.sql, back.parent_session) || (no !== null && no !== "too_deep")) back.parent_session = top;
    }
    // It was put under another since: that comes back first.
    if (table === "session" && back.bot === 1 && (readSession(tx.sql, key)?.parent_session ?? null) !== null) return refuse("refused", "not_top");
    // Nor is one a bot again that `thread.bot` would refuse by now (thread.ts).
    const again = table === "session" && back.bot === 1 ? readSession(tx.sql, key) : null;
    if (again && again.slack_thread_key !== null) return refuse("refused", "slack_thread");
    if (again && !conversationFree(tx.sql, again, personKey(again.owner))) return refuse("refused", "conversation_taken");
    // The schedule an op set is ended by who undid it, not by who set it.
    if (table === "schedule" && back.status_reason === "undone") back.status_by = by;
    const ended = table === "schedule" && readSchedule(tx.sql, key)?.status === "ended";
    if (asBot.has(key)) ch.conversations.add(key);
    ch.set(table, key, back);
    const l = ended ? readSchedule(tx.sql, key) : null;
    const limit = l && l.status !== "ended" ? overLimit(tx, readSession(tx.sql, l.session_id)!) : null;
    if (limit) return limit;
  }

  // Whatever was put back, a conversation is shared, set and ended as its bot is when this commits (design 028 3.4, 5.1):
  // for every bot this left, and the bot of every conversation it wrote.
  const bots = new Set<string>();
  for (const [rk] of inverse) {
    const s = split(rk)[0] === "session" ? readSession(tx.sql, split(rk)[1]) : null;
    if (s && isSelf(s)) bots.add(s.id);
    else if (s && isConversation(tx.sql, s)) bots.add(s.parent_session!);
  }
  for (const id of bots) {
    // An op from when it was a thread that could be shared does not share the bot it now is (bot-state.ts).
    const alone = privateRows(readSession(tx.sql, id)!);
    if (alone) ch.set("session", id, alone);
    follow(tx, readSession(tx.sql, id)!);
  }

  tx.sql.exec("UPDATE op SET undone_by = ? WHERE id = ?", by, op.id);
  tx.stamp("op", op.id);
  // Undoing an undo makes the first op undoable again.
  if (op.name === "undo") {
    const first = parse<{ opId?: string }>(op.args, {}).opId;
    if (first && tx.sql.exec("UPDATE op SET undone_by = NULL WHERE id = ? RETURNING id", first).length > 0) tx.stamp("op", first);
  }
  const sessionId = op.session_id && readSession(tx.sql, op.session_id) ? op.session_id : null;
  const actor = op.by.startsWith("agent:") && isMember(p) ? actorOwner(tx.sql, { ...p, kind: "agent", session: op.by.slice(6) }) : null;
  if (actor) correction(tx, actor, `They undid this change of yours: ${undone(tx, parse<Undone>(op.args, {}))}`);
  const id = ch.op({ name: "undo", args: { opId: op.id, resolution: resolution ?? null }, sessionId, audience: op.audience });
  return applied({ op: id });
};

export const UNDO_MUTATIONS = { undo } satisfies Partial<Record<MutationName, MutationFn>>;
