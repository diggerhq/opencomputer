// A bot's conversations (design 028 1, 3.4, 4.5): the threads directly beneath a bot's own thread, one per person or
// Slack thread or client's key, in which the bot talks. Its own thread, the self, takes no person's words.
//
// Invariants:
// - a conversation's id follows from its bot and its key, so two callers at once make one row, and a link to it holds
//   whoever made it;
// - it is made with its bot's owner, audience, writers and settings, and those of the bot are applied to each from then
//   on (sessions.ts, mutations/changes.ts): a private bot is its owner's alone (bot-state.ts), and so is each of them;
// - but one of a published bot has speakers of its own (design 031 2, guarantee 8): it is read by them and the bot's
//   owner and written by them alone, the owner included. `writers` is who they are, always; no key is asked;
// - it has one, set when it is made and never again: the member its key names (`personOf`), so that a key a client chose
//   is one member's, or who wrote first in a direct message in Slack. One made for nobody is written by nobody;
// - but a thread in a Slack channel has several (`ofSeveral`, design 031 6.2): a member is one from the first message of
//   theirs that is taken (`slackConversation`) until they may not talk to the bot (bot-state.ts). It is nobody's to
//   look after: no one of them names it, sets it aside or has its questions on their home;
// - making one starts no process: its computer holds its row, and its runner comes up with the first message;
// - a thread with a key never leaves the thread it is beneath (placement.ts), and nothing is put under it. Beneath a
//   thread that is no bot it is an ordinary thread otherwise (records.ts `isConversation`); made a bot again, the
//   thread has it as a conversation again, and it is again as its bot is (`follow`);
// - a thread with a conversation's id that is not that bot's thread with that key is never taken for one.
//
// Not here yet: a private bot of a thread in Slack. Moving that binding to a conversation (4.5, steps 2 and 3) waits on
// the machine without Slack (design 029), so there is no such bot: `thread.bot` refuses one (`slack_thread`), and the
// hourly pass un-makes any from before (`convertBots`).

import type { Origin } from "../../api-objects/objects.js";
import { crockfordNow } from "../../ids/slack-ids.js";
import { firstTurnId } from "../../ids/session-ids.js";
import type { Sql } from "../../durable/sql.js";
import { privateRows } from "./bot-state.js";
import { parse } from "./parse-json.js";
import { descendantsOf, readSession, type SessionRec } from "./records.js";
import { setRows, shareAs } from "./sessions.js";
import { startThread } from "./start-thread.js";
import { emptySummary, summaryOf, working } from "./summary.js";
import { firstTurn, type StartInput, type Tx } from "./tx.js";

/** A conversation's session id, from its bot and its key: `cs_` + 16. */
export const conversationId = (bot: string, key: string): string => `cs_${crockfordNow(`bot-conversation\0${bot}\0${key}`, 16)}`;

/** The key of the conversation a person has with a bot, by their member id. */
export const personKey = (member: string): string => `user:${member}`;

/** A key a client may choose (design 028 7.6): the platform's own have a colon, which these cannot. */
export const isClientKey = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9._-]{1,128}$/.test(v) && !RESERVED_KEYS.has(v);

/** Not keys: `me` is the caller's own conversation, which the edge resolves, and the other two are path segments. */
const RESERVED_KEYS = new Set(["me", ".", ".."]);

/** A conversation of a published bot, which has speakers of its own. Neither column changes once it is made. */
export const ofSpeaker = (s: Pick<SessionRec, "subject" | "conversation_key">): boolean => s.subject !== null && s.conversation_key !== null;

/** The member whose conversation a published bot's key is, `user:<member>` or `user:<member>:<their client's key>`; null when it names none. */
export const personOf = (key: string): string | null => /^user:(usr_[0-9a-z]+)(?::.+)?$/.exec(key)?.[1] ?? null;

/** Where in Slack someone wrote to a published bot. `thread`: the `ts` of the channel's thread, the message's own when it begins one; null in a direct message, which is one because Slack says so. */
export interface SpokenAt {
  team: string;
  channel: string;
  thread: string | null;
}

/** The key of the conversation at a place in Slack: a channel's thread is one, and a direct message is one whatever thread of it is written in. */
export const slackKey = ({ team, channel, thread }: SpokenAt): string => `slack:${team}:${channel}${thread === null ? "" : `:${thread}`}`;

/** Where in Slack a published bot's conversation is, from its key (`slackKey`); null for one elsewhere, and for any other thread. */
export function slackPlaceOf(s: Pick<SessionRec, "subject" | "conversation_key">): SpokenAt | null {
  const [, team, channel, thread] = (ofSpeaker(s) && /^slack:([^:]+):([^:]+)(?::([^:]+))?$/.exec(s.conversation_key!)) || [];
  return team && channel ? { team, channel, thread: thread ?? null } : null;
}

export type Spoken = Pick<SessionRec, "subject" | "conversation_key" | "writers">;

/** A published bot's conversation that anyone who may talk to the bot joins by writing in it: a thread in a Slack channel. */
export const ofSeveral = (s: Pick<SessionRec, "subject" | "conversation_key">): boolean => ofSpeaker(s) && /^slack:[^:]+:[^:]+:[^:]+$/.test(s.conversation_key!);

/** The members who speak in a published bot's conversation; none in any other thread. */
export function speakersOf(s: Spoken): string[] {
  const writers = ofSpeaker(s) ? parse<unknown>(s.writers, null) : null;
  return Array.isArray(writers) ? writers.map((w: string) => w.slice("user:".length)) : [];
}

/** `writers` as stored, of these members. */
export const writersOf = (members: string[]): string => JSON.stringify(members.map(personKey));

/**
 * Whose a thread is to look after (design 031 2, guarantee 8): its owner's, but a published bot's conversation is its
 * person's. What it asks, they are asked; what is changed of it, they change and undo. Null for one of
 * several, whose thread has who answers. One made for nobody is its owner's, who reads it, so that what it asks is seen.
 */
export const holderOf = (s: Spoken & Pick<SessionRec, "owner">): string | null => (!ofSpeaker(s) ? s.owner : ofSeveral(s) ? null : (speakersOf(s)[0] ?? s.owner));

/** The audience of what is no one member's: nobody is sent it, and whoever reads its thread finds it there. */
const NO_ONES = "nobody";

/** The audience of what a thread asks, and of what its holder did to it: the thread's own, but in a published bot's conversation its person alone. */
export function heldAudience(s: Spoken & Pick<SessionRec, "owner" | "audience">): string {
  if (!ofSpeaker(s)) return s.audience;
  const holder = holderOf(s);
  return holder === null ? NO_ONES : `member:${holder}`;
}

/** The key a conversation is kept by for the member who names it `key`: beneath a published bot a client's key is theirs, so two members' same key is two conversations. */
export const storedKey = (bot: Pick<SessionRec, "subject">, member: string, key: string): string =>
  bot.subject !== null && isClientKey(key) ? `${personKey(member)}:${key}` : key;

/** `storedKey` the other way: the key as its own member's client named it, and as it is kept for anyone else. */
export const keyFor = (member: string, key: string): string => {
  const own = `${personKey(member)}:`;
  return key.startsWith(own) ? key.slice(own.length) : key;
};

/**
 * A bot's own thread that has conversations: it takes no person's turn, raises no need, and what is addressed to it
 * goes to a conversation.
 */
export const isSelf = (s: Pick<SessionRec, "bot" | "parent_session">): boolean => s.bot === 1 && s.parent_session === null;

/** A bot's conversations, the oldest first; none for a thread that is not a self. */
export function conversationsOf(sql: Sql, bot: SessionRec): SessionRec[] {
  if (!isSelf(bot)) return [];
  return sql.exec<SessionRec>("SELECT * FROM session WHERE parent_session = ? AND conversation_key IS NOT NULL ORDER BY created_at, id", bot.id);
}

/** The self a conversation is of; null for any other thread. */
export function selfOf(sql: Sql, s: Pick<SessionRec, "conversation_key" | "parent_session">): SessionRec | null {
  if (s.conversation_key === null || s.parent_session === null) return null;
  const parent = readSession(sql, s.parent_session);
  return parent && isSelf(parent) ? parent : null;
}

/** The threads a conversation's agent reaches as its bot does (5.1): the self's, by whichever of the two the principal names. */
export function agentsOf(sql: Sql, bot: SessionRec): string[] {
  return [`agent:${bot.id}`, ...conversationsOf(sql, bot).map((c) => `agent:${c.id}`)];
}

/** The id a conversation would have is held by a thread that is not it (a client chose the id at create). */
export class ConversationIdTaken extends Error {
  constructor(readonly id: string) {
    super(`conversation id taken: ${id}`);
  }
}

/** This bot's conversation with this key: the row with the derived id, beneath it, with the key. Anything else under that id is not one. */
const isThe = (found: SessionRec, bot: SessionRec, key: string): boolean => found.conversation_key === key && found.parent_session === bot.id;

/** Whether `bot` can have a conversation with `key`: no other thread holds its id. */
export function conversationFree(sql: Sql, bot: SessionRec, key: string): boolean {
  const found = readSession(sql, conversationId(bot.id, key));
  return !found || isThe(found, bot, key);
}

/**
 * The conversation of `bot` with `key`, made if there is none (3.4). `first`: a message to begin or go on with, from
 * `first.as`; without one a new conversation is idle. `bot` is a self: the caller has checked. `person`: who speaks in
 * one that is made of a published bot.
 */
export function conversationOf(tx: Tx, bot: SessionRec, key: string, first: StartInput = {}, person: string | null = personOf(key)): { s: SessionRec; made: boolean } {
  const id = conversationId(bot.id, key);
  const found = readSession(tx.sql, id);
  // Not adopted, and not touched: the caller's transaction ends. `thread.bot` asks first (`conversationFree`).
  if (found && !isThe(found, bot, key)) throw new ConversationIdTaken(id);
  if (!found) {
    const from = parse<Origin>(bot.origin, { type: "api", client: null, slack: null });
    const s = startThread(
      tx,
      {
        id,
        owner: bot.owner,
        ownerName: bot.owner_name,
        ownerEmail: bot.owner_email,
        origin: { type: from.type === "slack" ? "api" : from.type, client: from.client, slack: null },
        machine: bot.machine,
        createdBy: "platform",
        placedBy: null,
        writers: bot.subject === null ? parse<"members" | string[]>(bot.writers, "members") : person === null ? [] : [personKey(person)],
        summary: emptySummary(summaryOf(bot).settings ?? {}, null),
        audience: bot.audience,
        parentSession: bot.id,
        doneAt: bot.done_at,
        conversationKey: key,
      },
      first.firstInput === undefined ? { idle: true } : first,
    );
    // Everything beneath the bot is this one's to reach as well, however deep (who-may.ts `reach`, access.ts).
    for (const under of descendantsOf(tx.sql, bot.id)) if (under.id !== id) tx.sendAccess(under.id);
    return { s, made: true };
  }
  if (first.firstInput !== undefined) {
    tx.accept(id, { id: first.turnId ?? firstTurnId(id), kind: "turn", body: firstTurn(first), trace: first.trace, runId: first.runId, cause: first.cause }, first.as);
  }
  return { s: found, made: false };
}

/**
 * A message `member` wrote in Slack, taken into the conversation it is in (design 031 6.2); null when that is another
 * member's direct message. Whether they may talk to the bot, the caller has asked. In a channel's thread they speak from
 * here on, before the message goes to its log, and read what was said before they came.
 */
export function slackConversation(tx: Tx, bot: SessionRec, at: SpokenAt, member: string, first: StartInput): { s: SessionRec; made: boolean } | null {
  const key = slackKey(at);
  const found = readSession(tx.sql, conversationId(bot.id, key));
  if (found && isThe(found, bot, key)) {
    const speakers = speakersOf(found);
    if (!speakers.includes(member)) {
      if (!ofSeveral(found)) return null;
      setRows(tx, found, { audience: found.audience, writers: writersOf([...speakers, member]) });
    }
  }
  return conversationOf(tx, bot, key, first, member);
}

/**
 * What a bot is, its conversations are (3.4, 5.1): shared as it is (a published bot's are not), with its settings, and
 * ended or open as it is.
 * Run when a thread becomes a bot again, for the conversations that stayed beneath it as keyed threads meanwhile and
 * may have been shared, set or ended by themselves. While it is a bot, each change to it reaches them where it is
 * made: access and settings in sessions.ts, Done and open again in mutations/changes.ts.
 */
export function follow(tx: Tx, bot: SessionRec): void {
  const settings = summaryOf(bot).settings ?? {};
  for (const c of conversationsOf(tx.sql, bot)) {
    if (!ofSpeaker(c) && (c.audience !== bot.audience || c.writers !== bot.writers)) shareAs(tx, c, bot);
    if ((c.done_at === null) !== (bot.done_at === null)) {
      const ended = bot.done_at === null ? { done_at: null, outcome: null, done_by: null, earlier_at: null } : { done_at: bot.done_at, outcome: bot.outcome, done_by: bot.done_by, earlier_at: bot.done_at };
      const columns = Object.entries(ended);
      tx.sql.exec(`UPDATE session SET ${columns.map(([k]) => `${k} = ?`).join(", ")} WHERE id = ?`, ...columns.map(([, v]) => v), c.id);
      tx.stamp("session", c.id);
      if (bot.done_at !== null && working(summaryOf(c))) tx.interrupt(c.id);
    }
    const has = summaryOf(c).settings ?? {};
    const differs = Object.fromEntries(Object.entries(settings).filter(([k, v]) => JSON.stringify((has as Record<string, unknown>)[k]) !== JSON.stringify(v)));
    if (Object.keys(differs).length > 0) tx.accept(c.id, { id: `ie_${crockfordNow(`follow\0${c.id}\0${tx.version()}`, 16)}`, kind: "settings", body: differs });
  }
}

/**
 * The thread `s` is a bot (4.5), safe to run twice: whatever sets `bot` runs it (mutations/changes.ts), and Org's
 * hourly pass for every bot that has no conversation of its owner. Its owner has a conversation with it, the ones it
 * had the last time it was one are as it is, and its log is told it is a self, from when it refuses a person's turn.
 * Nothing is stored for the self's first block: its runner asks at each turn's start.
 */
export function becomeBot(tx: Tx, s: SessionRec): void {
  if (s.parent_session !== null || s.role !== null) return;
  if (!conversationFree(tx.sql, s, personKey(s.owner))) return;
  if (s.bot !== 1) {
    tx.sql.exec("UPDATE session SET bot = 1 WHERE id = ?", s.id);
    tx.stamp("session", s.id);
  }
  const self = readSession(tx.sql, s.id)!;
  if (!isSelf(self)) return;
  const alone = privateRows(self);
  if (alone) setRows(tx, self, alone);
  const bot = readSession(tx.sql, self.id)!;
  follow(tx, bot);
  const { made } = conversationOf(tx, bot, personKey(self.owner));
  // Where its own log stood: what is above is the talk it had as a thread, which its page shows above the chat (8.3).
  const end = summaryOf(self).lastSeq;
  if (made && end > 0 && self.bot_from_seq === null) {
    tx.sql.exec("UPDATE session SET bot_from_seq = ? WHERE id = ?", end, self.id);
    tx.stamp("session", self.id);
  }
  // Nothing from before it was a bot is handed up: its place in the feed starts at the store's count, which is one
  // for the organization (schema.ts `bot_event`), never at its own newest row. Left as it is for one made a bot again.
  if (self.told === null) {
    const count = tx.sql.exec<{ seq: number }>("SELECT seq FROM sqlite_sequence WHERE name = 'bot_event'")[0]?.seq ?? 0;
    tx.sql.exec("UPDATE session SET told = ? WHERE id = ?", count, self.id);
  }
  // Who reaches what follows from whether it is a bot, for it and everything beneath it (5.1).
  tx.sendAccess(self.id);
  for (const under of descendantsOf(tx.sql, self.id)) tx.sendAccess(under.id);
}

/**
 * The hourly pass: every open bot that has no conversation of its owner gets them (`becomeBot`), and a bot of a
 * thread in Slack, which there is none of (the note above), is a thread again, by `unmake`. Each bot's log and its
 * conversations' are told their access again: a push that failed for good is made up for here.
 */
export function convertBots(tx: Tx, unmake: (s: SessionRec) => void): void {
  for (const s of tx.sql.exec<SessionRec>("SELECT * FROM session WHERE bot = 1 AND parent_session IS NULL AND role IS NULL")) {
    if (s.slack_thread_key !== null) {
      unmake(s);
      continue;
    }
    if (s.done_at === null && !readSession(tx.sql, conversationId(s.id, personKey(s.owner)))) becomeBot(tx, s);
    // Whatever left a conversation out of step with its bot (shared, set or ended otherwise) is put right here.
    else follow(tx, s);
    tx.sendAccess(s.id);
    for (const c of conversationsOf(tx.sql, s)) tx.sendAccess(c.id);
  }
}
