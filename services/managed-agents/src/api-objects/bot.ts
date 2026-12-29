// Bots, their conversations and their feed, as the API says them (design 028 7.1). Every field is there, null when empty.

import type { SessionSettings, SessionStatus } from "./objects.js";

/** `suspended`: published, and its owner has left the organization. */
export type BotState = "private" | "published" | "suspended";
/** Who may talk to a published bot: every member of the organization, or these, by member id. */
export type BotAudience = "org" | { people: string[] };

export interface Bot {
  /** Also the id of its session. */
  id: string;
  name: string | null;
  /** The first paragraph of what it keeps about itself. */
  summary: string | null;
  doc: { rev: number; at: string | null };
  settings: SessionSettings;
  state: BotState;
  /** Null for a private bot, which is its owner's alone. */
  audience: BotAudience | null;
  /** The member who made it, and answers for it. */
  maker: string;
  /** To its owner: the private bot this one was published from. */
  publishedFrom: string | null;
  /** To its owner: the bot published from this one. */
  publishedAs: string | null;
  metadata: Record<string, string>;
  /** The end of its feed when this was read. */
  cursor: string;
  createdAt: string;
  lastActiveAt: string | null;
  /** When it was ended; null while it is open. */
  endedAt: string | null;
}

export type NeedState = "open" | "answered" | "withdrawn" | "void";

/** Something the bot waits on a person for. */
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
  state: NeedState;
  answer: { option?: number; text?: string } | null;
  createdAt: string;
}

export interface Conversation {
  key: string;
  botId: string;
  sessionId: string;
  status: SessionStatus;
  /** The open ones. */
  needs: BotNeed[];
  createdAt: string;
  lastMessageAt: string | null;
}

export interface BotEvent {
  id: string;
  type: string;
  createdAt: string;
  /** The key; null for the bot's own thread and the work beneath it. */
  conversation: string | null;
  sessionId: string;
  turnId: string | null;
  /** Its place in that session's journal. */
  seq: number | null;
  /** `user:<id>`, on what a person did. */
  actor: string | null;
  data: Record<string, unknown>;
}

export interface BotDoc {
  text: string;
  rev: number;
  by: string | null;
  at: string | null;
}

/** Something a bot was seen to do with a connection or a repository. */
export interface BotUse {
  kind: "connection" | "repository";
  /** The connection's id, or the repository's id at GitHub: the same when its name changes. */
  id: string;
  /** Its name when it was last used: `Linear as Dana`, `acme/api`. */
  label: string;
  /** `call`: a request through the connection. `checkout`: a session checked the repository out. `mint`: it was given a GitHub token for it. */
  operation: "call" | "checkout" | "mint";
  first: string;
  /** May be a few minutes behind. */
  last: string;
  /** Whether this alone is reason to propose the bot be given it: only a checkout is. Advice, not a right. */
  suggested: boolean;
}
