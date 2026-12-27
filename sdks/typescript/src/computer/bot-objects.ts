// Bots over the HTTP API (design 028 7): what `/bots` takes and answers. Every field of an answer is there, null when empty.

import type { WriteOptions } from "./client-interface.js";
import type { AccessInput, Ask, SessionStatus } from "./session-objects.js";

export interface Bot {
  /** Also the id of its session. */
  id: string;
  name: string | null;
  /** The first paragraph of what it keeps about itself. */
  summary: string | null;
  doc: { rev: number; at: string | null };
  /** The end of its feed when this was read. */
  cursor: string;
  createdAt: string;
  lastActiveAt: string | null;
}

/** Something a bot waits on a person for. */
export interface BotNeed {
  id: string;
  sessionId: string;
  /** Where it was raised, or the conversation that started the work that raised it. */
  conversation: string | null;
  what: string;
  options: { label: string; then?: string }[];
  /** The place in `options` of the one it would pick. */
  recommend: number | null;
  /** What waits for the answer. */
  holds: string | null;
  state: BotNeedState;
  answer: { option?: number; text?: string } | null;
  createdAt: string;
}

export type BotNeedState = "open" | "answered" | "withdrawn" | "void";

export interface Conversation {
  /** Yours, or `user:<id>` for a person's own, which `me` names to them. */
  key: string;
  botId: string;
  sessionId: string;
  status: SessionStatus;
  /** The open ones. */
  needs: BotNeed[];
  createdAt: string;
  lastMessageAt: string | null;
}

/** What each type of event says. A reader skips a type it does not know. */
export interface BotEventData {
  "message.received": { messageId: string; text: string; truncated: boolean };
  "message.withdrawn": { messageId: string };
  "message.refused": { messageId: string; reason: string };
  /** `unasked`: it answers no message. */
  "message.sent": { text: string; truncated: boolean; unasked: boolean };
  "turn.silent": Record<string, never>;
  "turn.failed": { error: { code: string; message: string }; text: string | null; truncated: boolean; unasked: boolean };
  "turn.cancelled": { text: string | null; truncated: boolean; unasked: boolean };
  "need.opened": { need: BotNeed };
  "need.closed": { need: BotNeed };
  "ask.opened": { ask: Ask };
  "ask.closed": { ask: Ask };
}

interface BotEventOf<T extends string, D> {
  /** The same event always has the same one: drop a repeat by it. */
  id: string;
  type: T;
  createdAt: string;
  /** The key; null for the bot's own thread and the work beneath it. */
  conversation: string | null;
  sessionId: string;
  turnId: string | null;
  seq: number | null;
  /** `user:<id>`, on what a person did. */
  actor: string | null;
  data: D;
}

export type BotEvent = { [T in keyof BotEventData]: BotEventOf<T, BotEventData[T]> }[keyof BotEventData];

export interface BotDoc {
  text: string;
  rev: number;
  by: string | null;
  at: string | null;
}

/** A bot's name, settings and access. */
export interface BotSettings {
  name?: string;
  model?: string;
  effort?: string;
  speed?: string;
  mode?: string;
  access?: AccessInput;
  metadata?: Record<string, string>;
}

/** `POST /bots`: a new bot, `doc` being what it knows from the start; or `from`, a session that becomes one. */
export type CreateBotBody = (BotSettings & { doc?: string }) | { from: string };

export interface PageQuery {
  limit?: number;
  cursor?: string;
}

/** `after`: what came since that cursor, oldest first; absent, from the start. `before`: what came before it, newest first. */
export type BotEventsQuery = ({ after?: string; before?: never } | { before: string; after?: never }) & {
  /** Default 100, at most 500. */
  limit?: number;
  /** A conversation's key, or `me`. */
  conversation?: string;
  /** Whole, or a beginning and `*`: `message.*` is the transcript. */
  types?: string[];
};

/** `POST …/messages`: it was accepted. `cursor`: the end of the feed before it, to read its answer from. */
export interface MessageAccepted {
  conversation: string;
  sessionId: string;
  messageId: string;
  cursor: string;
}

/** Each throws `Refused` on an error reply, with its `code` and what else it says. */
export interface BotsClient {
  create(body?: CreateBotBody, o?: WriteOptions): Promise<Bot>;
  list(q?: PageQuery): Promise<{ bots: Bot[]; nextCursor: string | null }>;
  get(bot: string): Promise<Bot>;
  update(bot: string, body: BotSettings, o?: WriteOptions): Promise<Bot>;
  /** Ends it and its conversations. */
  delete(bot: string, o?: WriteOptions): Promise<void>;
  /** Tells the bot something without a conversation: it owes no reply. */
  tell(bot: string, text: string, o?: WriteOptions): Promise<{ turnId: string }>;
  /** Its feed: every conversation's messages, turns and needs. Read again from `cursor` for what came since. */
  events(bot: string, q?: BotEventsQuery): Promise<{ events: BotEvent[]; cursor: string; hasMore: boolean }>;
  /** `key`: one of yours, or `me` for the caller's own. */
  conversations: {
    /** The latest message first. */
    list(bot: string, q?: PageQuery): Promise<{ conversations: Conversation[]; nextCursor: string | null }>;
    get(bot: string, key: string): Promise<Conversation>;
    /** The one with this key, made when there is none. */
    open(bot: string, key: string, o?: WriteOptions): Promise<Conversation>;
    /** Sends a message, and makes the conversation when there is none. The answer comes in `events`. */
    send(bot: string, key: string, text: string, o?: WriteOptions): Promise<MessageAccepted>;
  };
  needs: {
    /** The open ones, oldest first. */
    list(bot: string, q?: { conversation?: string }): Promise<{ needs: BotNeed[] }>;
    /** With one of its options (from 0), words or both. `turnId` is absent when the answer started no turn. */
    answer(bot: string, need: string, answer: { option?: number; text?: string }, o?: WriteOptions): Promise<{ state: BotNeedState; turnId?: string }>;
  };
  doc: {
    get(bot: string): Promise<BotDoc>;
    /** `baseRev`: the `rev` the text was changed from. `Refused` with `conflict` when it has moved. */
    put(bot: string, body: { text: string; baseRev: number }, o?: WriteOptions): Promise<{ rev: number }>;
  };
}

