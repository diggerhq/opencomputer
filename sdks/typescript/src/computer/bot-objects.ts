// Bots over the HTTP API (design 028 7): what `/bots` takes and answers. Every field of an answer is there, null when empty.

import type { WriteOptions } from "./client-interface.js";
import type { Ask, Session, SessionStatus } from "./session-objects.js";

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
  settings: Session["settings"];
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
  /** When it was ended; null while it is open. An ended one is read as before, and takes no writes. */
  endedAt: string | null;
}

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

/** An entry to publish a bot with. `tools`: of a connector, those it may call; absent, every approved one. A secret is given to the published bot, with `grants.put`. */
export type BotGrantEntry = Pick<BotGrant, "id" | "rights" | "tools"> & { kind: Exclude<GrantKind, "secret"> };

/** All that crosses from a private bot to the one published from it. */
export interface PublishBotBody {
  /** The text its Doc starts with. */
  doc: string;
  /** The `rev` of the private bot's Doc that `doc` was made from. */
  docRev: number;
  audience: BotAudience;
  grants: BotGrantEntry[];
  /** Absent: the private bot's. Another name publishes another bot from the same one. */
  name?: string;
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
  /** Of a published bot that asks its owner for something it cannot reach; null for every other need. */
  proposal: BotProposal | null;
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
  /** `untold`: taken back before the bot had looked at it for its memory. */
  "message.withdrawn": { messageId: string; untold?: true };
  /** Not taken, though its send was accepted: this can come later. */
  "message.refused": { messageId: string; reason: string };
  /** `unasked`: no person took part in this turn. */
  "message.sent": { text: string; truncated: boolean; unasked: boolean };
  "turn.silent": Record<string, never>;
  "turn.failed": { error: { code: string; message: string }; text: string | null; truncated: boolean; unasked: boolean };
  "turn.cancelled": { text: string | null; truncated: boolean; unasked: boolean };
  "need.opened": { need: BotNeed };
  "need.closed": { need: BotNeed };
  /** `truncated`: the ask was too long to carry, so what it asks, and its answer, were left out. Read them in the session. */
  "ask.opened": { ask: Ask; truncated: boolean };
  "ask.closed": { ask: Ask; truncated: boolean };
  /** To its owner, on the private bot's feed: the bot published from it. */
  "bot.published": { bot: string; name: string | null };
  /** To its owner. `rev`: the list's, after the change. */
  "bot.grants.changed": { rev: number; change: "added" | "removed" | "changed"; grant: Pick<BotGrant, "kind" | "id" | "label"> };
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

export type BotSlackState = "none" | "creating" | "unknown" | "awaiting_consent" | "awaiting_approval" | "active" | "failed";

/**
 * Why an app is not made, not installed or no longer in Slack: a code, and the same in a person's words. Beside
 * `awaiting_consent` it is why the last click on Allow did not do it; another click may.
 */
export interface BotSlackFailure {
  code:
    | "app_limit_reached" | "token_expired" | "token_not_accepted" | "rate_limited" | "name_not_accepted" | "address_not_accepted" | "app_not_accepted"
    | "not_allowed" | "not_completed" | "permissions_missing" | "whole_enterprise" | "other_workspace"
    | "removed_from_slack" | "workspace_changed";
  message: string;
}

/** A published bot's own Slack app. */
export interface BotSlack {
  attempt?: string;
  /** `unknown`: Slack did not answer, so the app may be there. No other is made until the attempt is removed. */
  state: BotSlackState;
  /** When it came to this state. */
  since?: string;
  /** To the bot's owner, while a click in Slack is wanted: where Allow is. For an hour, and for one click; each read gives a new one. */
  installUrl?: string;
  failure?: BotSlackFailure;
  /** The organization's Slack workspace, where the app's token has to be from. Absent: none is connected, and no app can be made. */
  team?: { id: string; name: string };
  /** `name`: what Slack shows, which holds 35 characters. `url`: opens the app in Slack, once it is there. */
  app?: { id: string; name: string; url?: string };
}

/** An app taken off here that Slack would not let us take out there: `message` says what its owner does. */
export interface BotSlackLeft {
  app: { id: string; name: string };
  message: string;
}

/** Why the app does not act for the bot: a code, and the same in a person's words. */
export interface BotGitHubFailure {
  code: "expired" | "other_account" | "not_as_asked" | "no_webhook_secret" | "removed_on_github" | "key_rejected";
  message: string;
}

/** The app as GitHub has it. `settingsUrl`: where whoever it belongs to changes or deletes it. */
export interface BotGitHubApp {
  id: number;
  slug: string;
  name: string;
  settingsUrl: string;
}

/** What each has, but where there is none. */
export interface BotGitHubAttempt {
  id: string;
  /** When it came to this state. */
  since: string;
  /** The GitHub account it is for. In every other one the bot acts as OpenComputer. */
  account: { id: number; login: string };
}

/** A published bot's own GitHub App, by its `state`. */
export type BotGitHub =
  /** The bot acts as OpenComputer. */
  | { state: "none" }
  /** `createUrl`, to the bot's owner: a page that goes on to GitHub. Each read gives a new one, for an hour. */
  | (BotGitHubAttempt & { state: "awaiting_creation"; createUrl?: string })
  /** `installUrl`, to the bot's owner. */
  | (BotGitHubAttempt & { state: "awaiting_install"; app: BotGitHubApp; installUrl?: string })
  | (BotGitHubAttempt & { state: "active" | "suspended"; app: BotGitHubApp })
  | (BotGitHubAttempt & { state: "failed"; failure: BotGitHubFailure; app?: BotGitHubApp });

export type BotGitHubState = BotGitHub["state"];

/** What is left on GitHub of an app removed here: `app`, the registration, which stays until its owner deletes it. */
export interface BotGitHubLeft {
  removed: true;
  /**
   * `uninstalled`: it is installed nowhere. `pending`: GitHub did not answer, and is asked again. `manual`: a person has to
   * uninstall it. `none`: there was no app to uninstall; `message` says what may be left to delete.
   */
  github: "uninstalled" | "pending" | "manual" | "none";
  app?: BotGitHubApp;
  message?: string;
}

/** A bot's name and settings. A `metadata` key set to null is taken away. */
export interface BotSettings {
  name?: string;
  model?: string;
  effort?: string;
  speed?: string;
  mode?: string;
  metadata?: Record<string, string | null>;
}

/** `POST /bots`: a new bot, `doc` being what it knows from the start; or `from`, a session that becomes one. */
export type CreateBotBody = (Omit<BotSettings, "metadata"> & { metadata?: Record<string, string>; doc?: string }) | { from: string };

export interface PageQuery {
  limit?: number;
  cursor?: string;
}

/** `archived`: `"false"`, the default, the open ones; `"true"`, the ended ones; or `"all"`. */
export interface BotsQuery extends PageQuery {
  archived?: "true" | "false" | "all";
}

/**
 * `after`: what came since that cursor, oldest first; absent, from the start. `before`: newest first, from the event the
 * cursor stands at and including it, or `"latest"`, from the end.
 */
export type BotEventsQuery = ({ after?: string; before?: never } | { before: string; after?: never }) & {
  /** Default 100, at most 500. */
  limit?: number;
  /** A conversation's key, or `me`. */
  conversation?: string;
  /** At most 20, each whole, or a beginning and `*`: `message.*` is the transcript. */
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
  list(q?: BotsQuery): Promise<{ bots: Bot[]; nextCursor: string | null }>;
  get(bot: string): Promise<Bot>;
  /** `audience`: who may talk to a published bot. */
  update(bot: string, body: BotSettings & { audience?: BotAudience }, o?: WriteOptions): Promise<Bot>;
  /**
   * Makes a published bot from a private one of yours, which goes on as it was. The same again, with any
   * `idempotencyKey`, gives the same bot. Everything is checked first, and a refused one makes nothing. `Refused` over an
   * entry says which in `grant`, and why in `reason`; `not_found` has no `reason`. With a `bot`, one was made and is
   * not open: publish again to finish it, or `delete` it.
   */
  publish(bot: string, body: PublishBotBody, o?: WriteOptions): Promise<Bot>;
  /**
   * Ends a private bot and its conversations. They can still be read; `create({ from })` opens it again. Removes one that
   * is still `publishing`. `Refused` for a published one: ending its session ends it, for good.
   */
  delete(bot: string, o?: WriteOptions): Promise<void>;
  /** Tells the bot something without a conversation: it owes no reply. One it could not be given within a day is dropped. */
  tell(bot: string, text: string, o?: WriteOptions): Promise<{ turnId: string }>;
  /** Its feed: every conversation's messages, turns and needs. Read again from `cursor` for what came since. */
  events(bot: string, q?: BotEventsQuery): Promise<{ events: BotEvent[]; cursor: string; hasMore: boolean }>;
  /** `key`: one of yours, or `me` for the caller's own. */
  conversations: {
    /** The latest message first; those without one last. */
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
  /** What a published bot can use. For its owner, with a key they made. */
  grants: {
    list(bot: string): Promise<BotGrants>;
    /** `rev`: the list's when it was read. `Refused` with `conflict` when it has moved. `tools`: of a connector, those it may call; absent, every approved one. `rights`: of a repository; absent, `read`. `notice` says when a token to write may still work. `value`: a secret's, by whose name `id` is; `file`: hand it over as a file. */
    put(bot: string, entry: Pick<BotGrant, "kind" | "id">, body: { rev: number; tools?: { name: string; digest: string }[]; rights?: BotGrant["rights"]; value?: string; file?: boolean }, o?: WriteOptions): Promise<BotGrants>;
    /** Taken away at once. `notice` says what is lost with a repository, and when a token for it may still work. */
    remove(bot: string, entry: Pick<BotGrant, "kind" | "id">, q?: { rev?: number }, o?: WriteOptions): Promise<BotGrants>;
  };
  /** A published bot's own Slack app. */
  slack: {
    get(bot: string): Promise<BotSlack>;
    /**
     * Makes it, unless one is there that is not `failed`: then says how that one stands. `configurationToken`: Slack's app
     * configuration access token, used once and kept nowhere. An app Slack would not make is `failed`, not an error. For its owner.
     */
    add(bot: string, body: { configurationToken: string }, o?: WriteOptions): Promise<BotSlack>;
    /** Takes it out of Slack, or forgets an attempt. Null when nothing of it is left. For its owner or an organization admin. */
    remove(bot: string, o?: WriteOptions): Promise<BotSlackLeft | null>;
  };
  /** A published bot's own GitHub App, as which it acts in one GitHub account. */
  github: {
    get(bot: string): Promise<BotGitHub>;
    /**
     * Starts one, or goes on with one that is not installed yet. Its owner then opens `createUrl`, and after that `installUrl`.
     * `account`: GitHub's id of the account it is for, needed when the organization has several (`account_ambiguous`). For its owner.
     */
    add(bot: string, body?: { account?: number }, o?: WriteOptions): Promise<BotGitHub>;
    /** The bot acts as OpenComputer again. For its owner or an organization admin. */
    remove(bot: string, o?: WriteOptions): Promise<BotGitHubLeft>;
  };
  /** A published bot, for whoever it talks to: who made it, and what it can use by name. */
  card(bot: string): Promise<BotCard>;
  /** The cards of the published bots the caller may talk to, their own among them, the newest first. */
  cards(q?: PageQuery): Promise<{ cards: BotCard[]; nextCursor: string | null }>;
  /** What it and everything beneath it was seen to use since `observedSince`, the latest first. For its owner. */
  uses(bot: string, q?: PageQuery): Promise<{ uses: BotUse[]; nextCursor: string | null; observedSince: string }>;
  doc: {
    get(bot: string): Promise<BotDoc>;
    /** `baseRev`: the `rev` the text was changed from. `Refused` with `conflict` when it has moved. */
    put(bot: string, body: { text: string; baseRev: number }, o?: WriteOptions): Promise<{ rev: number }>;
  };
}

