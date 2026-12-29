// Whom a bot's turn answers, and under which message (design 031, 6.4). The writer of a direct message writes in all of
// it: at its top level, and in the threads people begin there. So the place of a call is not the writer's alone but its
// turn's, which each `open` says (contract.ts `ThreadOpen.asked`) and this keeps, by turn: the log does not carry it,
// and an object that wakes has nothing else to know it by.
//
// The main app's turns say none of it, and nothing here is asked for its threads.

import type { Call, Fold } from "../../../../../computer/contracts/slack/thread-fold.js";
import type { Sql } from "../../durable/sql.js";
import type { AskedTurn, SlackThread } from "./contract.js";

/** Turns kept. A call is for the turn that runs or one just before it. */
const KEPT = 50;

export const askedTable = (sql: Sql): void => void sql.exec("CREATE TABLE asked (n INTEGER PRIMARY KEY, turn TEXT NOT NULL UNIQUE, root TEXT, person TEXT)");

/** What a turn was asked with is what its first `open` said. In `open`'s transaction. */
export function keepAsked(sql: Sql, turns: AskedTurn[]): void {
  for (const { turn, root, person } of turns) sql.exec("INSERT INTO asked (turn, root, person) VALUES (?, ?, ?) ON CONFLICT(turn) DO NOTHING", turn, root ?? null, person ?? null);
  if (turns.length) sql.exec("DELETE FROM asked WHERE n <= (SELECT MAX(n) FROM asked) - ?", KEPT);
}

/** Where a call goes and whom it is for, when its turn says so. */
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

/** The turn a call's message is named by (`messageName`: a reply's `<turn>.<nth>`); none for a card, a panel, an ask, and what is no message. */
export function turnOf(call: Call): string | undefined {
  if (call.to !== "message" || /^(card|agents|ask)\./.test(call.message)) return undefined;
  return /^(.+)\.\d+$/.exec(call.message)?.[1];
}

/**
 * The place of each call of a bot's feed. A reply names its turn. A file, a card and an ask are told from the event
 * that made them (`madeIn`): they may go out after the next turn began. Anything else is the running turn's. A turn
 * nobody asked for (a subagent that ended) goes where the last one that was asked is.
 */
export function places(sql: Sql, thread: SlackThread, madeIn: (ref: string) => string | undefined): (call: Call, fold?: Fold) => Where {
  type Row = { n: number; root: string | null; person: string | null };
  const row = (turn: string | undefined): Row | undefined =>
    (turn === undefined ? undefined : sql.exec<Row>("SELECT n, root, person FROM asked WHERE turn = ?", turn)[0]) ?? sql.exec<Row>("SELECT n, root, person FROM asked ORDER BY n DESC LIMIT 1")[0];
  const rootOf = (r: Row | undefined) => r?.root ?? thread.ts ?? undefined;
  return (call, fold) => {
    const ref = fold?.out[`c${call.n}`]?.lost?.ref;
    const running = fold?.turn.id || undefined;
    const mine = row(turnOf(call) ?? (ref === undefined ? undefined : madeIn(ref)) ?? running);
    const where: Where = { threadTs: rootOf(mine), ...(mine?.person ? { person: mine.person } : {}) };
    if (thread.ts === null && call.to === "session" && call.status === "processing" && mine) {
      const before = sql.exec<{ root: string | null }>("SELECT root FROM asked WHERE n < ? ORDER BY n DESC LIMIT 1", mine.n)[0]?.root;
      if (before && before !== where.threadTs) where.left = before;
    }
    return where;
  };
}
