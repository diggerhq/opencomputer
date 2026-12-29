// Whom a message is for, where several apps share a thread (design 031, 6.6): one rule, asked before any turn by the
// organization's own app and by every bot's, so that no two of them answer it, nor both leave it.
//
// Invariants:
// - a message that names apps is for each of them and no other, whether they take it or not;
// - one that names none is for the app last named before it in its thread that took the message: by Slack's time, then
//   by the place in the text, never by the order requests arrive. With none, it is the organization's app's if that
//   follows the thread, and otherwise nobody's;
// - the answer for a message is given once and kept, whichever app's delivery came first; nothing later changes it;
// - an app that has not yet said whether it took a message is waited for, for a bounded time;
// - an organization with no bot in Slack stores nothing here, and every message is its own app's: what is read is only
//   whether there is a bot, and tables that are empty.
//
// A direct message is for its app, and is not asked about.

import type { Sql } from "../../durable/sql.js";
import { parseSessionKey } from "../../host-protocol/session-key.js";
import { processGroup } from "./outbox.js";
import { settings } from "./tables.js";

/** The organization's own app, beside the bots, which go by their id. */
export const MAIN = "";

/** An app a message names, and where in its text. */
export interface Named {
  app: string;
  place: number;
}

/** A message, by Slack's time of it (fixed width, so compared as text). `key`: its thread's (`sessionKey`). */
export interface Message {
  key: string;
  channel: string;
  ts: string;
}

/** The apps it is for, or the one that is waited for and for how long at most (ms). */
export type Whom = { apps: string[] } | { waits: string; ms: number };

/** How long an app may take to say whether it took a message. A bot asks Slack about it first. */
const SAYS_MS = 10_000;
/** The organization's app says it when its turn is taken, which is tried for half a minute (`PROCESS_SCHEDULE`). */
const MAIN_SAYS_MS = 60_000;
/** Longer than any app repeats or retries a message. */
const KEPT_MS = 24 * 60 * 60_000;
/** What an app missed in a thread, for it to read when it is next spoken to; and how long a bot that takes nothing there keeps one. */
const MISSED_MS = 30 * KEPT_MS;

/** The bots in Slack, by their user there. */
const bots = (sql: Sql): Map<string, string> => new Map(sql.exec<{ bot: string; user: string }>("SELECT bot, bot_user AS user FROM bot_apps WHERE bot_token IS NOT NULL AND bot_user IS NOT NULL").map((b) => [b.user, b.bot]));

/** The organization's apps that a text names, as Slack writes it. */
export function namedIn(sql: Sql, text: string): Named[] {
  const apps = bots(sql);
  const main = settings.get(sql, "slackBotUserId");
  if (main) apps.set(main, MAIN);
  const places = new Map<string, number>();
  for (const m of text.matchAll(/<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/g)) {
    const app = apps.get(m[1]!);
    if (app !== undefined) places.set(app, m.index);
  }
  return [...places].map(([app, place]) => ({ app, place }));
}

/** Whether another app than the organization's own may be spoken to at all. */
export const anyBot = (sql: Sql): boolean => sql.exec("SELECT 1 FROM bot_apps WHERE bot_token IS NOT NULL LIMIT 1").length > 0;

/** Whether it is known whom the message is for. */
export const isKnown = (sql: Sql, channel: string, ts: string): boolean => sql.exec("SELECT 1 FROM whom WHERE channel = ? AND ts = ?", channel, ts).length > 0;

/** Whom the message is for, in the caller's transaction: as it was answered before, else by the rule, and kept. */
export function whom(tx: Sql, { key, channel, ts }: Message, named: Named[]): Whom {
  const kept = tx.exec<{ apps: string }>("SELECT apps FROM whom WHERE channel = ? AND ts = ?", channel, ts)[0];
  if (kept) return { apps: JSON.parse(kept.apps) as string[] };
  const now = Date.now();
  let apps = named.map((n) => n.app);
  if (!apps.length) {
    const last = lastNamed(tx, key, ts, now);
    if ("waits" in last) return last;
    apps = [last.app];
  }
  prune(tx, now);
  for (const { app, place } of named) tx.exec("INSERT OR IGNORE INTO named (channel, ts, app, key, place, state, until) VALUES (?, ?, ?, ?, ?, 'pending', ?)", channel, ts, app, key, place, now + SAYS_MS);
  tx.exec("INSERT INTO whom (channel, ts, key, apps, missed) VALUES (?, ?, ?, ?, ?)", channel, ts, key, JSON.stringify(apps), apps.includes(MAIN) ? 0 : 1);
  return { apps };
}

/** The app that has the thread at that time. One no longer in Slack has none, nor a bot that took nothing there for long: it is as if nobody had been named. */
function lastNamed(sql: Sql, key: string, ts: string, now: number): { app: string } | { waits: string; ms: number } {
  const rows = sql.exec<{ app: string; state: string; until: number }>("SELECT app, state, until FROM named WHERE key = ? AND ts < ? AND state != 'not' ORDER BY ts DESC, place DESC", key, ts);
  const there = new Set([MAIN, ...bots(sql).values()]);
  for (const { app, state, until } of rows) {
    if (state === "taken") return { app: there.has(app) && (app === MAIN || until > now) ? app : MAIN };
    if (there.has(app) && until > now) return { waits: app, ms: until - now };
  }
  return { app: MAIN };
}

/** Whether a message without a name is the bot's: what it is sent without one is otherwise not looked at. `waits`: it may be, and that is not known yet. */
export function has(sql: Sql, bot: string, key: string, ts: string): "yes" | "no" | "waits" {
  const last = lastNamed(sql, key, ts, Date.now());
  return "waits" in last ? "waits" : last.app === bot ? "yes" : "no";
}

/** The organization's app has the message, and says what became of it when it was its turn. */
export const mainHasIt = (tx: Sql, channel: string, ts: string): void => void tx.exec("UPDATE named SET until = ? WHERE channel = ? AND ts = ? AND app = ? AND state = 'pending'", Date.now() + MAIN_SAYS_MS, channel, ts, MAIN);

/**
 * An app took a message, or did not: refused, or could not read it. What is taken stays so. A bot has the thread from
 * the message that named it for as long as it takes one there now and then, also one that names nobody. Returns the owed
 * group of the organization's app that may have waited for this, if the message named this one.
 */
export function said(tx: Sql, channel: string, ts: string, app: string, took: boolean): string | null {
  const row = tx.exec<{ key: string }>("UPDATE named SET state = ? WHERE channel = ? AND ts = ? AND app = ? AND state != 'taken' RETURNING key", took ? "taken" : "not", channel, ts, app)[0];
  if (took && app !== MAIN) tx.exec("UPDATE named SET until = ? WHERE app = ? AND state = 'taken' AND key = (SELECT key FROM whom WHERE channel = ? AND ts = ?)", Date.now() + MISSED_MS, app, channel, ts);
  const where = row && parseSessionKey(row.key);
  return where ? processGroup(`${where.channelId}:${where.threadTs}`) : null;
}

/** The first message before `ts` in the thread that was for others and that the organization's app has not read since. */
export const missedSince = (sql: Sql, key: string, ts: string): string | undefined => sql.exec<{ ts: string }>("SELECT ts FROM whom WHERE key = ? AND missed = 1 AND ts < ? ORDER BY ts LIMIT 1", key, ts)[0]?.ts;

/** It has read the thread up to that message. */
export const caughtUp = (tx: Sql, key: string, ts: string): void => void tx.exec("UPDATE whom SET missed = 0 WHERE key = ? AND missed = 1 AND ts < ?", key, ts);

function prune(tx: Sql, now: number): void {
  const before = (ms: number) => `${Math.floor((now - ms) / 1_000)}.000000`;
  tx.exec("DELETE FROM whom WHERE ts < ? AND (missed = 0 OR ts < ?)", before(KEPT_MS), before(MISSED_MS));
  // Which bot has a thread is kept until it has taken nothing there for long: without a row it is the organization's app.
  tx.exec("DELETE FROM named WHERE ts < ? AND (state != 'taken' OR until < ? OR EXISTS (SELECT 1 FROM named n WHERE n.key = named.key AND n.state = 'taken' AND (n.ts > named.ts OR (n.ts = named.ts AND n.place > named.place))))", before(KEPT_MS), now);
  tx.exec("DELETE FROM named WHERE ts < ? AND app = ?", before(KEPT_MS), MAIN);
}
