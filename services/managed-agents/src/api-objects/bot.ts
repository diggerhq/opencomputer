// Bots, their conversations and their feed, as the API says them (design 028 7.1). Every field is there, null when empty.

import type { SessionAccess, SessionSettings, SessionStatus } from "./objects.js";

export interface Bot {
  /** Also the id of its session. */
  id: string;
  name: string | null;
  /** The first paragraph of what it keeps about itself. */
  summary: string | null;
  doc: { rev: number; at: string | null };
  settings: SessionSettings;
  access: SessionAccess;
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
