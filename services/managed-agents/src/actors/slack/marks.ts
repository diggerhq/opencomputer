// The messages whose turn has not begun, and whether 👀 is on them. The Slack actor puts 👀 on and takes it off
// (029, S5): what became of a message comes from SessionLog, by the id of its turn, so no one else needs its Slack `ts`.

import type { Sql } from "../../durable/sql.js";
import { turnIdFor } from "../../ids/slack-ids.js";
import type { MessageProgress } from "../session-log/contract.js";

interface Mark {
  n: number;
  ts: string;
  eyes: number;
  message_seq: number | null;
  steered_into: string | null;
  waits: "queued" | "steered" | null;
}

const ofThread = (sql: Sql, key: string): Mark[] => sql.exec<Mark & Record<string, SqlStorageValue>>("SELECT rowid AS n, ts, eyes, waits, message_seq, steered_into FROM marks WHERE thread_key = ? ORDER BY rowid", key);

export const marks = {
  /** A message that will run as a turn, in the caller's transaction. */
  add: (tx: Sql, key: string, ts: string, under: string | null = null) => void tx.exec("INSERT INTO marks (thread_key, ts, under) VALUES (?, ?, ?) ON CONFLICT DO NOTHING", key, ts, under),
  /** 👀 is about to be put on it. */
  eyes: (sql: Sql, key: string, ts: string) => void sql.exec("UPDATE marks SET eyes = 1 WHERE thread_key = ? AND ts = ?", key, ts),
  drop: (tx: Sql, key: string, ts: string) => void tx.exec("DELETE FROM marks WHERE thread_key = ? AND ts = ?", key, ts),
  /** Where the message at `ts` is answered, while it waits. */
  under: (sql: Sql, key: string, ts: string | undefined): { under: string | null } | undefined =>
    ts === undefined ? undefined : sql.exec<{ under: string | null }>("SELECT under FROM marks WHERE thread_key = ? AND ts = ?", key, ts)[0],
  /** `what` is about to be said to those who wait. The latest message there; undefined when none waits, or one that does was told. */
  tell(tx: Sql, key: string, what: string): { ts: string; under: string | null } | undefined {
    const all = tx.exec<{ ts: string; under: string | null; told: string }>("SELECT ts, under, told FROM marks WHERE thread_key = ? ORDER BY rowid", key);
    if (all.some((m) => m.told.split(" ").includes(what))) return undefined;
    tx.exec("UPDATE marks SET told = told || ' ' || ? WHERE thread_key = ?", what, key);
    return all.at(-1);
  },
  untold: (tx: Sql, key: string): void => void tx.exec("UPDATE marks SET told = '' WHERE thread_key = ?", key),
  /** The thread's messages, the latest last. */
  in: (sql: Sql, key: string): string[] => ofThread(sql, key).map((m) => m.ts),
  /** The turn id of each of the thread's messages, by its `ts`. */
  ids: async (sql: Sql, key: string): Promise<Map<string, string>> => new Map(await Promise.all(marks.in(sql, key).map(async (ts) => [await turnIdFor(key, ts), ts] as const))),

  /** What `said` changes, in the caller's transaction: the messages 👀 goes on, and the ones it comes off. Told twice, it changes nothing more. */
  apply(tx: Sql, key: string, ids: ReadonlyMap<string, string>, said: MessageProgress): { on: string[]; off: string[] } {
    const all = ofThread(tx, key);
    const named = (id: string) => all.find((m) => m.ts === ids.get(id));
    if (said.is === "queued" || said.is === "steered") {
      const mark = named(said.id);
      if (!mark) return { on: [], off: [] };
      tx.exec("UPDATE marks SET eyes = 1, waits = ?, message_seq = ?, steered_into = ? WHERE rowid = ?", said.is, said.is === "steered" ? said.messageSeq : null, said.is === "steered" ? said.turnId : null, mark.n);
      return { on: mark.eyes ? [] : [mark.ts], off: [] };
    }
    const own = said.is === "began" || said.is === "ended" ? named(said.turnId) : said.is === "over" ? named(said.id) : undefined;
    // Messages are taken in order: one before a message whose turn begins, which does not wait in the queue, was replaced by it.
    const over = all.filter((m) => {
      if (m === own) return true;
      if (said.is === "ended") return m.steered_into === said.turnId;
      if (said.is === "read") return m.message_seq === said.messageSeq;
      if (said.is !== "began") return false;
      // Replaying an earlier start cannot consume a later steer.
      if (m.message_seq !== null) return m.message_seq < said.seq;
      return own !== undefined && m.n < own.n && m.waits === null;
    });
    for (const m of over) tx.exec("DELETE FROM marks WHERE rowid = ?", m.n);
    return { on: [], off: over.filter((m) => m.eyes).map((m) => m.ts) };
  },
};
