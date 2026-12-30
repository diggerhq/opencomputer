// Bots, their conversations and their feed, as the API says them (design 028 7.1). Every field is there, null when empty.

import type { SessionSettings, SessionStatus } from "./objects.js";

/**
 * `publishing`: made by a publish that has not finished, so it takes no messages; publishing it again finishes it.
 * `suspended`: published, and its owner has left the organization.
 */
export type BotState = "private" | "publishing" | "published" | "suspended";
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

/**
 * What a published bot asks its owner to let it use: one entry, whole and fixed. A yes gives exactly this, for this
 * audience, and is refused as `stale` when who can talk to the bot has changed since. A secret is given with its value, on
 * the bot's list: a yes alone is refused as `needs_value`.
 */
export interface BotProposal {
  kind: GrantKind;
  id: string;
  /** "Linear": all that whoever talks to the bot is told of it. */
  name: string;
  /** "Linear as Dana", for its owner. */
  label: string;
  /** `use` for a connection or a secret, `read` or `write` for a repository. */
  rights: string;
  /** A connector's: the tools the bot could call, each as its owner had approved it when the bot asked. */
  tools?: { name: string; digest: string }[];
  /** How many more its owner had approved, too many to name in one question: a yes gives none of these. */
  toolsLeftOut?: number;
  /** A secret's: the bot asks for it as a file, and the variable of its name holds the path. */
  file?: true;
  /** Who could talk to the bot when it asked: they get answers drawn from what it can use. */
  audience: BotAudience;
  /** The session that asked first, and what it said it needs this for. */
  asked: { sessionId: string; reason: string; at: string };
}

export type GrantKind = "connection" | "repository" | "secret";

/** One thing a published bot can use. A secret's value is in no answer. */
export interface BotGrant {
  kind: GrantKind;
  /** The connection's id, the repository's id at GitHub, or the secret's name. */
  id: string;
  /** "Linear", "acme/api", "STRIPE_KEY": all that whoever talks to the bot is told of it. */
  name: string;
  /** "Linear as Dana", "acme/api", for its owner. */
  label: string;
  /** `use` of a connection or a secret. Of a repository `read`, or `write`: also to push, and to open and merge pull requests. */
  rights: "use" | "read" | "write";
  /** A connector's: the tools the bot may call, each as it was approved. One that changes is not called until approved again. */
  tools?: { name: string; digest: string }[];
  /** A secret's: the bot has it as a file, and the variable of its name holds the path. */
  file?: true;
  /** False while the connection is disconnected, or the organization's GitHub App does not reach the repository. */
  available: boolean;
  addedBy: string;
  addedAt: string;
}

export interface BotGrants {
  grants: BotGrant[];
  /** Moves with each change of the list, or of who can talk to the bot. A write sends the one it read. */
  rev: number;
  /** What the change does beyond the list. */
  notice?: string;
}

/** A published bot as anyone it talks to sees it. */
export interface BotCard {
  id: string;
  name: string | null;
  summary: string | null;
  state: BotState;
  maker: { id: string; name: string | null };
  /** One line for each service, repository and secret. `label` is its name alone: "Linear", never whose account it is. */
  canUse: Pick<BotGrant, "kind" | "label" | "rights" | "available">[];
  /** Who reads what they say, and where it may be used: shown where they write. */
  notice: string;
  /** The workspace it is in with a Slack app of its own, and the app's address there; null while it is in none. */
  slack: { team: { id: string; name: string }; url: string } | null;
  createdAt: string;
  endedAt: string | null;
}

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
  /** Of a published bot that asks its owner for something it cannot reach; null for every other need. */
  proposal: BotProposal | null;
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
