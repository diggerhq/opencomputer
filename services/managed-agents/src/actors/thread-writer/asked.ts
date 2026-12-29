// Whom a bot's turn answers, and under which message (design 031, 6.4). The writer of a direct message writes in all of
// it: at its top level, and in the threads people begin there. So the place of a call is not the writer's alone but its
// turn's, which each `open` says (contract.ts `ThreadOpen.asked`) and this keeps, by turn: the log does not carry it,
// and an object that wakes has nothing else to know it by.
//
// Which turn a call is of is kept as well (`Turns`), with the fold that will make it: a file, a card, an ask or a note
// can go out long after the next turn began, also from an object that woke in between. Nothing here guesses. A call
// whose turn has no place waits for that turn's `open`, and then fails and is said (fed.ts `sender`).
//
// The main app's turns say none of it: its folds carry no `Turns`, and nothing here is asked for its threads.

import type { Call, Fold } from "../../../../../computer/contracts/slack/thread-fold.js";
import type { Sql } from "../../durable/sql.js";
import { ASKED_MOST, type AskedTurn, type SlackThread } from "./contract.js";

/** Turns kept after they ran, for what the log may still say of one. More are kept only while something names them. */
export const KEPT = ASKED_MOST;
/** Turns the harness began by itself that are remembered after they ran. */
const SELF_KEPT = 8;

export function askedTable(sql: Sql): void {
  sql.exec("CREATE TABLE asked (turn TEXT PRIMARY KEY, dispatched INTEGER NOT NULL, root TEXT, person TEXT)");
  sql.exec("CREATE INDEX asked_order ON asked(dispatched)");
  // Live waits and the last KEPT failures. Successful waits leave no row.
  sql.exec("CREATE TABLE missing (turn TEXT PRIMARY KEY, since INTEGER NOT NULL, ended INTEGER)");
  sql.exec("CREATE INDEX waiting ON missing(since) WHERE ended IS NULL");
}

/** What a turn was asked with is what its first `open` said. In `open`'s transaction. */
export function keepAsked(sql: Sql, turns: AskedTurn[]): void {
  for (const { turn, dispatched, root, person } of turns) sql.exec("INSERT INTO asked (turn, dispatched, root, person) VALUES (?, ?, ?, ?) ON CONFLICT(turn) DO NOTHING", turn, dispatched, root ?? null, person ?? null);
}

/**
 * Forget the turns that are over: dispatched before the one that runs, not among the last `KEPT` of those, and named
 * by nothing in `needed`. One that has not run yet stays. So the table holds what is outstanding and `KEPT` more.
 */
export function trimAsked(sql: Sql, running: string | undefined, needed: Set<string>): void {
  if (running === undefined) return;
  const over = sql.exec<{ turn: string }>("SELECT turn FROM asked WHERE dispatched < (SELECT dispatched FROM asked WHERE turn = ?) ORDER BY dispatched DESC, turn LIMIT -1 OFFSET ?", running, KEPT);
  for (const { turn } of over) if (!needed.has(turn)) sql.exec("DELETE FROM asked WHERE turn = ?", turn);
}

/** Where a call goes and whom it is for. */
export interface Where {
  /** The thread it goes in; undefined: the top level of a direct message. */
  threadTs: string | undefined;
  person?: string;
  /**
   * The thread the turn before this one ran in, to be told the session no longer works there: the fold has one status
   * for the session, and a turn that begins before the last one's message is closed leaves none said there.
   */
  left?: string;
}

/** The turns a call is told by: its own, and for a status that says the session works, the one that was said of last. */
export interface Whose {
  turn?: string;
  left?: string;
}

/** The place of a call, by its turn. Undefined: a direct message's turn that no `open` told of. In a channel the thread is the place, whatever a turn says. */
export function placeOf(sql: Sql, thread: SlackThread, { turn, left }: Whose): Where | undefined {
  const row = (t: string | undefined) => (t === undefined ? undefined : sql.exec<{ root: string | null; person: string | null }>("SELECT root, person FROM asked WHERE turn = ?", t)[0]);
  const mine = row(turn);
  const person = mine?.person ? { person: mine.person } : {};
  if (thread.ts !== null) return { threadTs: thread.ts, ...person };
  if (!mine) return undefined;
  const threadTs = mine.root ?? undefined;
  const before = row(left)?.root;
  return { threadTs, ...person, ...(before && before !== threadTs ? { left: before } : {}) };
}

/**
 * Which turn each thing is of that a fold has still to send, or may write again. Plain data, kept with the fold and in
 * its commit. It names what is pending there and no more: `track` makes it anew each time.
 */
export interface Turns {
  /** By the fold's name of the thing (`pending`, `nameOf`). */
  of: Record<string, string>;
  /** The turn the fold runs, or ran last. */
  running?: string;
  /** Turns a message was received for while another ran, in order, until one of them or a later one begins. */
  heard: string[];
  /** Turns nobody asked for (a subagent ended, and the harness went on), each with the asked one that ran before it: it answers there. */
  self: [turn: string, asked: string][];
  /** The turn the session was last said to work for, and the one before it until that is answered. */
  said?: { turn: string; left?: string };
}

export const noTurns = (): Turns => ({ of: {}, heard: [], self: [] });

/** The turn a reply's message is named by (`messageName`: `<turn>.<nth>`); none for a card, a panel, an ask, and what is no message. */
export function turnOf(call: Call): string | undefined {
  return call.to === "message" ? turnIn(call.message) : undefined;
}
const turnIn = (message: string) => (/^(card|agents|ask)\./.test(message) ? undefined : /^(.+)\.\d+$/.exec(message)?.[1]);

/** The name of what a call makes or changes, when its turn is not in its own name. */
function nameOf(call: Call, fold: Fold): string | undefined {
  if (call.to === "file") {
    const out = fold.out[`c${call.n}`];
    const id = out?.below ?? out?.posted;
    return id === undefined ? undefined : `below.${id}`;
  }
  if (call.to === "thread") return call.key.replace(/@.*$/, "");
  if (call.to !== "message") return undefined;
  if (call.message.startsWith("card.")) return call.message.replace("card.", "below.");
  return /^(agents|ask)\./.test(call.message) ? call.message : undefined;
}

/** What a fold holds that it has still to send or may write again: files and cards, asks, panels, notes. */
function* pending(fold: Fold): Iterable<string> {
  for (const b of fold.below) yield `below.${b.id}`;
  for (const a of Object.values(fold.asks)) yield a.msg;
  for (const p of fold.panels) yield `agents.${p.id}`;
  for (const j of fold.closer) if (j.kind === "say") yield `note.${j.id}`;
  for (const t of fold.timers) if (t.kind === "held") yield t.ref;
}

/**
 * After each step of a fold, before its calls are sent. What is new in it, or made by one of `calls`, is of the turn its
 * event names (`at`), else of the running one. `asked`: the event is a message someone sent, for the turn `at`.
 */
export function track(t: Turns, fold: Fold, calls: Iterable<Call>, at: string | undefined, asked: boolean): void {
  const running = fold.turn.id || undefined;
  if (running !== undefined && running !== t.running) {
    const n = t.heard.indexOf(running);
    if (n >= 0) t.heard.splice(0, n + 1);
    else if (!(asked && at === running)) {
      const before = t.running === undefined ? undefined : askedOf(t, t.running);
      if (before !== undefined) t.self.push([running, before]);
    }
    t.running = running;
  }
  if (asked && at && at !== running && !t.heard.includes(at)) t.heard.push(at);
  const of: Record<string, string> = {};
  const turn = at || running;
  const name = (key: string | undefined) => {
    const its = key === undefined ? undefined : (t.of[key] ?? turn);
    if (its !== undefined) of[key!] = its;
  };
  for (const key of pending(fold)) name(key);
  for (const call of calls) name(nameOf(call, fold));
  t.of = of;
  if (t.self.length > SELF_KEPT) {
    const named = new Set([...Object.values(of), ...replies(fold)]);
    t.self = t.self.filter(([self], n) => n >= t.self.length - SELF_KEPT || named.has(self));
  }
}

const replies = (fold: Fold) => Object.keys(fold.msgs).flatMap((m) => turnIn(m) ?? []);

/** The turn someone asked for that `turn` is, or goes on from. */
const askedOf = (t: Turns, turn: string): string => t.self.find(([self]) => self === turn)?.[1] ?? turn;

/** Whose a call is, as it is made. It may be sent when the fold runs another turn. */
export function whose(t: Turns, fold: Fold, call: Call): Whose {
  const name = nameOf(call, fold);
  const turn = name === undefined ? (turnOf(call) ?? t.running) : t.of[name];
  if (turn === undefined) return {};
  const mine = askedOf(t, turn);
  if (call.to !== "session" || call.status !== "processing") return { turn: mine };
  if (t.said?.turn !== mine) t.said = { turn: mine, ...(t.said ? { left: t.said.turn } : {}) };
  return { turn: mine, ...(t.said.left === undefined ? {} : { left: t.said.left }) };
}

/** A status was answered: the thread left was told. */
export function told(t: Turns): void {
  if (t.said) delete t.said.left;
}

/** What is kept, for `trimAsked`: the turn asked for that runs, and every turn a kept fold may still ask the place of. */
export function trimmable(kept: { turns?: Turns; fold: Fold }[]): [running: string | undefined, needed: Set<string>] {
  const { turns } = kept[0]!;
  return [turns?.running === undefined ? undefined : askedOf(turns, turns.running), new Set(kept.flatMap(({ turns, fold }) => (turns ? needed(turns, fold) : [])))];
}

function needed(t: Turns, fold: Fold): string[] {
  const own = [...Object.values(t.of), ...replies(fold), ...(t.running === undefined ? [] : [t.running])].map((turn) => askedOf(t, turn));
  return [...own, ...t.heard, ...t.self.map(([, asked]) => asked), ...(t.said ? [t.said.turn, ...(t.said.left === undefined ? [] : [t.said.left])] : [])];
}
