// Org's contract (tracks and threads, spec 35 and 36.1): its RPC methods and the values they pass,
// the session rows and feed rows the edge and other actors hold, and the limits both sides check.

import type { Bot, BotAudience, BotCard, BotDoc, BotEvent, BotGrants, BotNeed, BotProposal, BotUse, Conversation, GrantKind, NeedState } from "../../api-objects/bot.js";
import type { UsedEntry } from "./bot-uses.js";
import type { SpokenAt } from "./conversations.js";
import type { RunStatus, Schedule, ScheduleRun, ScheduleStatus } from "../../api-objects/schedule.js";
import type { Origin, Session, SessionAccess, SessionSurface } from "../../api-objects/objects.js";
import type { SurfaceSpec } from "../../ids/surface-ids.js";
import type { Access, Closed, Principal } from "../../auth/principal.js";
import type { Subject } from "../../auth/subject.js";
import type { Dead } from "../../durable/outbox.js";
import type { Reply } from "../../durable/rpc-reply.js";
import type { GivenRepository, PublicComputerState, RepositoryRights } from "../computer/contract.js";
import type { Summary } from "../session-log/contract.js";
import type { Attachment, AttachmentFailure, AttachmentMeta, AttachmentSpec } from "./attachments.js";

export type { Attachment, AttachmentExternal, AttachmentFailure, AttachmentMeta, AttachmentSpec } from "./attachments.js";
export { AGENT_FIELDS, completeRefused, notCreator, urlRefused } from "./attachments.js";
// The object store the API handler signs URLs of (work 126, section 5): Org's, so the route reaches it here.
export { ATTACHMENT_BYTES_MAX } from "./limits.js";
export { MESSAGE_TEXT_MAX, USE_FRESH_MS } from "./limits.js";
export { attachmentKey, attachmentsOf, type Attachments, type AttachmentsEnv } from "../../attachments/store.js";

/** Who a caller is and the keys conversations go by, which the bots routes check before they ask Org. */
export { areFeedTypes } from "./bot-feed.js";
export { conversationId, isClientKey, personKey, slackKey } from "./conversations.js";
export { isMember } from "./who-may.js";

/** The mutation table: the API's `/work` routes match it (org/mutations/table.ts, which the SDK copies). */
export { EDGE_MUTATIONS, matchMutation, type MutationArgs, type MutationName, type MutationValues } from "./mutations/table.js";

/** The `session` feed row and the API's object (spec 35.1): today's `Session` and Org's fields. */
export interface SessionRow extends Session {
  titleBy: string | null;
  agentTitle: string | null;
  lastAgentSeq: number;
  blocked: boolean;
  inbox: Summary["inbox"];
  machine: string;
  /** No longer written (design 026 6.1): null, but `start` on a start session nothing was sent to, until it is removed. */
  role: "start" | null;
  /** The thread it is under; null for a top-level thread (design 026 5.4). */
  parentSession: string | null;
  position: number;
  placedBy: string | null;
  doneAt: string | null;
  doneBy: string | null;
  outcome: string | null;
  keep: boolean;
  /** A bot (design 028): a top-level thread that does not end. */
  bot: boolean;
  /** A published bot (design 031), a suspended or ended one too: it is one for life. False on its conversations, and on any other thread. */
  published: boolean;
  /** The key a conversation is addressed by beneath its bot (design 028 7.5); null for any other thread. */
  conversation: string | null;
  /** The member it is to look after (conversations.ts `holderOf`): its owner, but of a published bot's conversation its person; null for one of several. */
  holder: string | null;
  /** On a bot: the end of its own log when it became one; null for a bot from its start, and for any other thread. */
  botFromSeq: number | null;
  /** When a bot is next checked in on, if nothing else wakes it (check-in.ts); null for any other thread, and one that is Done. */
  checkAt: string | null;
  broughtBackAt: string | null;
  earlierAt: string | null;
  /** Since when this top-level thread has had a thread or a result under it. */
  thingSince: string | null;
  /** The id of the track this thread was, for the clients from before. */
  wasTrack: string | null;
  /** What stands above its text box (mutations/page.ts); `at`: when the agent last said the summary holds; `hiddenAt`: since when a person has put it away. */
  page: { summary: string | null; at: string | null; replies: string[]; hiddenAt: string | null };
  /** The schedule and run this thread is a run of (design 027); null for any other. */
  runOf: { scheduleId: string; runId: string } | null;
}

/** A feed row: `{ kind, id, version, …the table's fields in camelCase }`. `audience` only between actors. */
export type Row = { kind: string; id: string; version: number; audience?: string; [field: string]: unknown };
/** No longer sent (design 026 7.4): a thread's place is on its `session` row. */
export type PlaceRow = Row & { kind: "place"; trackId: string | null; position: number; parentSession: string | null; doneAt: string | null };
/** `kind` is the table; the table's own `kind` column is sent as `type` (lane 4's log). */
/**
 * What the platform holds of a result's pull request: GitHub's facts, and a merge or revert made from the surface (work 118).
 * A key is absent until it is known. An agent writes `meta`, never this.
 */
export type PullRecord = {
  /** The head commit, whether it is a draft, and the conclusion of the last check suite completed on that head. */
  head?: string | null;
  draft?: boolean | null;
  checks?: string | null;
  /** A merge or revert begun from the surface and not yet answered by GitHub. `at`: ms. */
  merging?: { by: string; at: number; head: string };
  reverting?: { by: string; at: number };
  /** A merge made from the surface. `op`: its line's row. `method` null until the edge says which. */
  merge?: { by: string; at: number; method: MergeMethod | null; base: string | null; sha: string | null; branchDeleted: boolean; op: string };
  /** The revert of that merge: its pull request, merged or left open (`why`, in GitHub's words). */
  revert?: { number: number; url: string; merged: boolean; by: string; at: number; why: string | null };
};
export type MergeMethod = "squash" | "merge" | "rebase";
export type ResultRow = Row & { kind: "result"; sessionId: string; type: string; ref: string; title: string | null; state: string | null; pull: PullRecord | null };
export type ReviewRow = { resultId: string; head: string; parts: unknown };
/** `trackId`: the Doc's stored key, the track's id for a Doc from before threads had parents. `sessionId`: the top-level thread it belongs to. */
export type DocRev = { trackId: string; sessionId: string; rev: number; by: string; at: string; text: string };

export type MachineState = PublicComputerState;
/** No longer written (design 026 6.1): a session is started with `role: null`. */
export type RoleSpec = { name: "track"; trackId: string } | { name: "start" } | { name: "actor" };

export interface CreateSessionBody {
  id?: string;
  input?: string;
  title?: string;
  model?: string;
  effort?: string;
  mode?: string;
  speed?: "fast" | "standard";
  metadata?: Record<string, string>;
  /** `claude` | `codex`: the Slack actor's `!claude` or `!codex` prefix. Absent: the owner's. */
  harness?: string;
  /** The Slack actor only: the thread's origin, as the API shows it. */
  origin?: Origin;
  /** Who may use it (spec 36.2); absent: the organization's default. Not for a Slack or role session. */
  access?: AccessInput;
}
/** `access` of a create or patch: `people` as member ids (`usr_…`), WorkOS user ids or emails. */
export interface AccessInput {
  mode: SessionAccess["mode"];
  people?: string[];
}
export type CreateSession = CreateSessionBody & {
  /** From an older client: the track whose thread it goes under. */
  trackId?: string;
  /**
   * The thread it goes under (design 026 5.5), or null for the top level. Absent: under the agent that
   * starts it, or at the top level for a person. An agent may name itself, a thread under it, or a
   * top-level thread of its owner; a person a thread they own.
   */
  parent?: string | null;
  /** Ignored: there is no start session any more. */
  role?: "start";
  writers?: "members" | string[];
  slackThread?: string;
  /** The creating member's name and email, for `Session.owner`: the edge's, from its credential. An agent's child takes its parent's. */
  person?: { name: string | null; email: string | null };
  /** With `input`: its turn's id (`tn_…`, the client's); absent, the session's first turn id (ids/session-ids.ts `firstTurnId`). */
  turnId?: string;
  /** The request's trace, carried to the first turn; not part of the create's idempotency. */
  trace?: string;
  /** The dashboard user id for PostHog. Set by the edge, never read from a request body, not stored. */
  analyticsUserId?: string;
  /** With `input`: the first turn's attachments, reserved by the edge (`attachmentReserve`) before the create; what the turn carries. */
  attachments?: AttachmentMeta[];
};
/** A read of a bot's feed: after a cursor, or before one with the newest first (`before: "latest"`: from the end). `types`: whole, or a prefix and `*`. */
export interface BotEventsQuery {
  after?: string;
  before?: string;
  limit?: number;
  conversation?: string;
  types?: string[];
}

export type BotWrite =
  | { op: "create"; body: Pick<CreateSessionBody, "title" | "model" | "effort" | "mode" | "speed" | "metadata">; doc?: string }
  | { op: "from"; from: string }
  | { op: "update"; bot: string; patch: Pick<SessionPatch, "title" | "metadata"> & { settings?: SettingsEntry["body"]; audience?: BotAudience } }
  | { op: "delete"; bot: string }
  | { op: "conversation"; bot: string; key: string }
  | { op: "message"; bot: string; key: string; text: string }
  | { op: "answer"; bot: string; need: string; option?: number; text?: string }
  | { op: "doc"; bot: string; baseRev: number; text: string }
  | { op: "tell"; bot: string; text: string }
  | { op: "publish"; bot: string; doc: string; docRev: number; audience: BotAudience; grants: BotGrantAsked[]; name?: string };

/** What a bot is to be able to use, as its owner names it. `tools`: of a connector, those it may call; absent, every approved one. `rights`: of a repository to write to. A secret is given to the bot once it is published. */
export type BotGrantAsked = { kind: Exclude<GrantKind, "secret">; id: string; tools?: { name: string; digest: string }[]; rights?: "write" };

/** One change to what a published bot can use. `rev`: the list it was made from. `secret`: a secret's, which Org hands on and keeps nowhere. */
export type GrantWrite = { bot: string; kind: GrantKind; id: string } & ({ op: "put"; tools?: { name: string; digest: string }[]; rights?: "write"; secret?: { value: string; file: boolean }; rev: number } | { op: "delete"; rev?: number });

export type BotWritten =
  | { op: "bot"; bot: Bot; made: boolean }
  | { op: "deleted" }
  | { op: "conversation"; conversation: Conversation; made: boolean }
  /** The caller sends it under `messageId`. `owed`: Org does too, with the conversation it made, and the log takes it once. */
  | { op: "message"; conversation: string; sessionId: string; messageId: string; cursor: string; owed: boolean }
  | { op: "answer"; state: NeedState; turnId?: string }
  | { op: "doc"; rev: number }
  | { op: "told"; turnId: string };

export interface SessionPatch {
  title?: string;
  archived?: boolean;
  metadata?: Record<string, string | null>;
  /** `PUT`/`DELETE …/aside`: the ask the session is set aside for, or null. */
  aside?: string | null;
  /** `PATCH` with `access`: Org checks it (org/sessions.ts `parseAccess`). */
  access?: AccessInput;
  /** `PATCH` with `model`, `effort`, `mode` or `speed`: one `settings` inbox entry, owed with the rest or not at all. */
  settings?: SettingsEntry;
}
export interface SettingsEntry {
  /** The entry's id: the edge derives it from the request's Idempotency-Key, so a retry is the same entry. */
  id: string;
  body: { model?: string; effort?: string; mode?: string; speed?: "fast" | "standard" };
  trace?: string;
}
/** The organization's settings for the session API (spec 36.1). */
/** Who drives a new Slack session: everyone in its thread (`open`, the default) or only its owner. */
export type SlackAccessDefault = "open" | "owner";
export interface OrgSettings {
  apiAccessDefault: "owner" | "org";
  /** People's Slack files (design 022, 5.3): copied into the store when the agent takes their turn (`copy`), or never (`link`). */
  slackFiles: "copy" | "link";
  /** CI runners (work 168, org/ci-settings.ts). */
  ci: OrgCiSettings;
  /** Extra machines (work 224, org/machines.ts). */
  machines: OrgMachinesSettings;
}
/** Whether `runs-on: opencomputer` jobs run on the organization's Computer (Max only), and their overflow. */
export interface OrgCiSettings {
  enabled: boolean;
  /** A job that finds no free slot runs on a Lambda MicroVM, billed from the balance. */
  overflow: boolean;
  /** The month's overflow spend at which overflow stops, in dollars. */
  overflowCapUsd: number;
}
/** An organization's extra machines (work 224, org/machines.ts): the operator's flag, and what admins set once it is on. */
export interface OrgMachinesSettings {
  /** The per-organization flag, off by default; only an operator sets it. Off: the first machine alone, and both numbers read 0. */
  allowed: boolean;
  /** Always-on machines beyond the first: never sleep, get work before burst ones, billed flat monthly. */
  alwaysOn: number;
  /** Burst machines that may wake when every awake machine is full (Off, 1, 2, 4, 8). */
  burst: 0 | 1 | 2 | 4 | 8;
  /** The month's burst spend at which no more wake, in dollars. */
  capUsd: number;
}
/** One of an organization's machines, the first one first (`Org.machines`). */
export interface OrgMachine {
  /** The organization's id for the first machine; `mc_` + 16 for any other (spec 34.1). */
  id: string;
  /** Its number as people see it: 1 for the first. */
  n: number;
  /** `unused`: an extra the numbers no longer reach, kept with its disk and never woken. */
  kind: "main" | "alwaysOn" | "burst" | "unused";
  /** As its Computer last published it (`acceptMachine`); null before it ever did. */
  state: string | null;
}
/** `PATCH /settings`: any field, and any field of `ci`; `machines` as admins set it (org/machines.ts). */
export type OrgSettingsPatch = {
  apiAccessDefault?: OrgSettings["apiAccessDefault"];
  slackFiles?: OrgSettings["slackFiles"];
  ci?: OrgCiSettings;
  machines?: Pick<OrgMachinesSettings, "alwaysOn" | "burst" | "capUsd">;
};
/** `GET /sessions`'s query, as today, plus `slackThread`. */
export interface ListQuery {
  owner?: string;
  status?: string[];
  origin?: string[];
  /** Absent: false. `all`: both. */
  archived?: boolean | "all";
  /** `metadata[key]=value` filters. */
  metadata?: Record<string, string>;
  q?: string;
  order?: "active" | "created";
  limit?: number;
  cursor?: string;
  slackThread?: string;
  /** The threads directly under a session (`session.parent_session`). */
  parent?: string;
}
/** A listed session: the feed's row, which carries its parent and Done (design 026 7.4). */
export type ListedSession = SessionRow;
export interface SessionPage {
  sessions: ListedSession[];
  nextCursor: string | null;
}


// ------------------------------------------------------------------ Org (36.1)

export type FeedFrame = {
  protocol: 1;
  org: string;
  subject: string;
  /** Cursors; `from` is null for a snapshot. */
  from: string | null;
  to: string;
  /** true: read again from `to`. */
  more: boolean;
  rows: Row[];
  gone: { kind: string; id: string }[];
  /** The feed version `to` names: a mutation's reply names the one that holds its effect. */
  version: number;
  /** `parentEarlier`: the Earlier threads under each parent, which the snapshot leaves out. `trackEarlier` is always empty: tracks are gone. */
  /** `earlier`: every thread out of the snapshot (`earlier_at` set). `parentEarlier`: those of them under each parent. `doneEarlier`: the top-level ones that are Done. */
  counts?: { earlier: number; trackEarlier: Record<string, number>; parentEarlier?: Record<string, number>; doneEarlier?: number };
};
/** What Org publishes to Live on `feed` (spec 40.4): rows and gone entries with their audience. */
export type FeedPush = {
  from: string;
  to: string;
  rows: (Row & { audience: string })[];
  gone: { kind: string; id: string; audience: string }[];
  /** The same range for a socket that did not announce `things` (legacy-projection.ts): tracks and places. */
  legacy?: { rows: (Row & { audience: string })[]; gone: { kind: string; id: string; audience: string }[] };
  version: number;
};
export type Occurrence = { n: string; key: string; kind: string; sessionId: string | null; trackId: string | null; by: string | null; at: string };
export type MutateRequest = {
  name: string;
  args: unknown;
  idem?: string;
  trace?: string;
  /** A member's or key's name and email, from the edge's credential, never a body's: `Session.owner` of a session the mutation makes (`track.create`'s agent). */
  person?: { name: string | null; email: string | null };
  /** What GitHub did, as the edge saw it, never a body's: `result.merge` and `result.revert` record it (http/api/result-merge.ts). */
  merge?: MergeFacts;
  revert?: RevertFacts;
  /** The entry `grant.ask` is for, as the edge looked it up, never a body's (http/api/bot-ask.ts). */
  ask?: AskFacts;
  /** Where the agent's tool call is in its log (design 026 5.1): the runner's `x-oc-turn`, `x-oc-call`, `x-oc-seq` headers, never a body's. Not part of the request's hash. */
  anchor?: AnchorFacts;
};
export type AnchorFacts = { turn?: string; call?: string; seq?: number };
/** What the edge knows and a body cannot claim: a mutation's fourth argument. */
export type EdgeFacts = Pick<MutateRequest, "person" | "merge" | "revert" | "ask" | "anchor"> & {
  /** Set by `proposal.accept` alone, for a `move` the copy from tracks carried: the depth cap does not refuse it. */
  carried?: true;
};
/**
 * What a bot asks for (design 031 5): `name`, as its sessions may say it, and the entry of what it can use that a yes adds;
 * null where there is none to give. `connector`: the name is one a person of the organization chose.
 */
export type AskFacts = { kind: GrantKind; name: string; connector?: boolean; entry: Pick<BotProposal, "id" | "label" | "rights" | "tools" | "file"> | null };
/** What the edge looks that entry up with. `used`: the connections the bot it was made from has used, the latest first. */
export type AskStart = { bot: string; machine: string; owner: string; used: string[] };
/** A merge GitHub made, of the commit `head`. `method` null: the pull request was found merged. */
export type MergeFacts = { number: number; base: string; head: string; method: MergeMethod | null; sha: string | null; branchDeleted: boolean };
/** A merge's revert: its pull request, and whether GitHub merged it (`why` not, in its words). */
export type RevertFacts = { number: number; url: string; title: string; merged: boolean; why: string | null };
export type MutateReply =
  /** `version`: the feed version that holds the effect; a client's feed that reached it shows it. */
  /** `replayed`: the reply an earlier request with this `Idempotency-Key` got; nothing was done now. */
  | { protocol: 1; version: number; value?: unknown; opId?: string; replayed?: true }
  | { error: { code: "refused" | "not_found" | "taken" | "conflict" | "idempotency_conflict" | "invalid_request" | "forbidden"; message?: string; reason?: string; [field: string]: unknown } };
/** Whose schedules, and which: `status` defaults to those not ended. `owner`: `me`, `anyone` or a member. */
export type SchedulesQuery = { session?: string; owner?: string; status?: ScheduleStatus[]; limit?: number; cursor?: string };
export type RunsQuery = { status?: RunStatus[]; limit?: number; cursor?: string };
/** A thread as list_work and the start block say it. */
export type ThreadLine<R> = {
  id: string;
  title: string;
  parent: string | null;
  state: "done" | "needs_you" | "finished" | "working" | "earlier" | "idle";
  outcome: string | null;
  status: string;
  /** The open ones a person sees. */
  needs: { id: string; what: string }[];
  results: R;
  /** Not yet ended; `input` cut short. */
  schedules: (Pick<Schedule, "id" | "when" | "status" | "nextAt" | "input"> & { lastRun: RunStatus | null })[];
  /** Only on a bot's conversation, as its bot is shown it (design 028 6.3): its key, when it was last active, and whether it wrote to the bot and has no word back since. */
  conversation?: { key: string; spokeAt: string | null; waits: boolean };
};
/** A message of a bot's own log from before it was a bot, as a conversation's first block quotes it. `who`: null for the bot itself. */
export type Quoted = { at: string; who: string | null; text: string };
export type LineResult = { id: string; type: string; ref: string; title: string | null; state: string | null };
export type LineResults = LineResult[];
export type Overview = { tracks: unknown[]; threads: ThreadLine<LineResults>[] };
/** What a thread's own agent starts from (design 028 5.1), `at` the time it was read. */
export type Start =
  | { bot: false; summary: string | null }
  | {
      /**
       * A bot's conversation (design 028 6.3): what its bot starts from, from the bot's row, naming no other conversation.
       * `told`: nothing of it is left to hand up to the bot. `who`: the member's name for a `user:` key, else null.
       * `earlier`: the last messages of the bot's own log from before it was a bot, oldest first; only while the conversation has said nothing.
       */
      bot: false;
      conversation: { key: string; bot: string; told: boolean; who: string | null };
      summary: string | null;
      at: string;
      doc: { rev: number; by: string | null; text: string; length: number };
      threads: ThreadLine<number>[];
      open: number;
      earlier?: Quoted[];
    }
  | {
      bot: true;
      summary: string | null;
      at: string;
      /** `by`: who saved `rev` (`agent:cs_…` for an agent), null before the first save. `text`: its beginning, of `length` characters. */
      doc: { rev: number; by: string | null; text: string; length: number };
      /** The bot itself, then those open beneath it: waiting on the person first, then the latest active. `results`: how many. */
      threads: ThreadLine<number>[];
      /** How many are open beneath it, listed here or not. */
      open: number;
    };
/** A thread's page, section by section, in the order it shows them. */
export type Page = { id: string; title: string; sections: { name: "needs" | "threads" | "made"; rows: PageRow[] }[] };
/** `thread`: the one it is from when that is not the page's own. `setBy`: who last set `visible`; null when nobody has. */
export type PageRow = {
  id: string;
  kind: string;
  title: string;
  state: string | null;
  createdAt: string | null;
  thread: { id: string; title: string } | null;
  visible: boolean;
  setBy: string | null;
};
/**
 * A link between two threads (links.ts). `thread`: the one at the other end, its title null when the caller may not read it.
 * `fromSeq`: the message it was written in, null for the summary. `toSeq`, `passage`: the message and the words it leads to.
 * `words`: the line it was written in. `by`: who wrote it; `agent` alone for one whose thread is not known.
 */
export type LinkRow = { thread: { id: string; title: string | null }; fromSeq: number | null; toSeq: number | null; passage: string | null; by: string; words: string; at: string };
/** `out`: the links in the thread; `in`: those to it from threads the caller may read. The latest first. */
export type ThreadLinks = { id: string; title: string; out: LinkRow[]; in: LinkRow[]; highlights: { seq: number; passage: string; by: string; at: string }[] };
export type SlackEcho =
  | { kind: "refused"; threadKey: string; person: string; code: string }
  /** `conversations`: published bots' in Slack, by session; `threadKeys`: the organization's own app's threads. */
  | { kind: "machine"; state: MachineState; threadKeys: string[]; conversations?: string[] };
export type SummaryPub = {
  sessionId: string;
  revision: number;
  summary: Summary;
  occurrences: SummaryOccurrence[];
};
/**
 * One event of a log's journal that Org is told of. `cause`: of a turn's end or a question, why that turn ran (design 026 5.7).
 * `turnId`: the turn it is of, from a log that says it. `said`: of a completed turn, 1 when it said something, 0 when it ended
 * silent or without a word.
 *
 * Its words (design 028 6.2), absent from a log that predates them. `text`: a received message's input, or what a turn
 * said by its end; cut to FEED_TEXT_CHARS, and `truncated` is then 1. `messageId`: of a message received or withdrawn,
 * the id its sender was answered with. `personIn`: of a turn's end, 1 when a person was in the turn, 0 when none.
 * `ask`: of `ask.opened` and `ask.closed`, the Ask as the log folds it, as JSON; without its content when that was too long to
 * carry, and `truncated` is then 1.
 */
export type SummaryOccurrence = {
  epoch: number;
  seq: number;
  kind: string;
  by: string | null;
  at: number;
  cause?: string | null;
  turnId?: string | null;
  said?: number | null;
  text?: string | null;
  truncated?: number | null;
  messageId?: string | null;
  personIn?: number | null;
  ask?: string | null;
  /** Of a failed turn: `{code, message}` as JSON. */
  error?: string | null;
};
/** Text on the feed is whole to this many characters (design 028 7.3); the whole is in the session's journal. */
export const FEED_TEXT_CHARS = 100_000;
export type MachinePub = {
  machine: string;
  revision: number;
  state: MachineState;
  previews: { sessionId: string; name: string; url: string }[];
};
/** `head` and `draft`: null when GitHub's object lacked them (they stay as they were). */
/** `checks`: a completed check suite's conclusion for `head`; null on a pull request event. `base`, `sha` (the merge commit): of a merged one. */
export type PullPub = { url: string; state: "open" | "merged" | "closed"; checks: string | null; title: string; at: number; head?: string | null; draft?: boolean | null; base?: string | null; sha?: string | null };

/** Org's whole store as an operator reads it: the statements that made it and every row of every table, of Org's own tables and `_migrations`. */
export interface OrgExport {
  schema: string[];
  tables: Record<string, Record<string, unknown>[]>;
}

/** The store is more than one export carries; `table` is where the reading stopped. Nothing is returned in part. */
export interface OrgExportTooLarge {
  error: "too_large";
  limit: number;
  table: string;
}

/** Where a published bot may have an app of its own. */
export type BotAppAt = "slack" | "github";
export type BotAppAct = "read" | "add" | "remove";

export interface TakenFromSlack {
  sessionId: string;
  made: boolean;
  /** Who reads what is said to the bot beside who is there: its owner. `bot`: its name. */
  readBy: { bot: string | null; owner: string; name: string | null };
}

/** A message someone wrote to a published bot in Slack. `id`: its turn's, which follows from the message, so that Slack's second delivery is the same turn. */
export interface SlackMessage extends SpokenAt {
  bot: string;
  text: string;
  id: string;
  /** In a direct message, the message it is answered under: the one that began the thread there. Absent: at the top level. */
  root?: string;
  trace?: string;
}

export interface OrgRpc {
  /**
   * The store as it stands, for rehearsing the things migration on a copy (work 174). Operator only
   * (GET /internal/org/export); reads and nothing else, so it neither migrates nor creates an Org.
   * To be removed with the old UI.
   */
  exportStore(limit?: number): Promise<OrgExport | OrgExportTooLarge>;
  // the directory
  /** `acts`: whether the caller may act on it. An agent may start a thread it then may not: at the top level, or under a thread it is not above. */
  createSession(p: Principal, body: CreateSession): Promise<Reply<{ session: SessionRow; place: null; duplicate: boolean; acts: boolean }>>;
  getSession(p: Principal, id: string): Promise<Reply<{ session: SessionRow }>>;
  /** Owner first (spec 36.1): only the owner changes anything of it; one it is shared with gets `owner_only`, anyone else `session_not_found`. */
  patchSession(p: Principal, id: string, patch: SessionPatch): Promise<Reply<{ session: SessionRow }>>;
  listSessions(p: Principal, q: ListQuery): Promise<Reply<SessionPage>>;
  settings(p: Principal): Promise<OrgSettings>;
  /** Admins only (`admin_required`). */
  setSettings(p: Principal, patch: OrgSettingsPatch): Promise<Reply<{ settings: OrgSettings }>>;
  /** The Slack actor only, `!access default`: who drives a new Slack session. Admins only (`admin_required`). */
  setSlackAccessDefault(p: Principal, value: SlackAccessDefault): Promise<Reply<{ value: SlackAccessDefault }>>;

  // the feed and the work part
  feed(p: Principal, q: { after?: string; kinds?: string[]; legacy?: boolean }): Promise<FeedFrame | { reset: true; cursor: null }>;
  mutate(p: Principal, m: MutateRequest): Promise<MutateReply>;
  threads(p: Principal, q: { earlier?: boolean; done?: boolean; trackId?: string; before?: string; limit?: number; legacy?: boolean }): Promise<{ rows: Row[]; next: string | null }>;
  /** One thread's `session`, `place` and `result` rows, as `threads` holds them; null when `p` may not see it. */
  thread(p: Principal, sessionId: string, legacy?: boolean): Promise<{ rows: Row[] } | null>;
  search(p: Principal, q: { q: string; limit?: number; legacy?: boolean }): Promise<{ rows: Row[] }>;
  result(p: Principal, id: string): Promise<ResultRow | null>;
  /** Before the edge merges or reverts a result's pull request: whether `p` may, and the row. `replay`: the reply this request already got (its `Idempotency-Key`), to send again. */
  /** Before `grant.ask`: whether the session may ask its bot's owner, and whose the entry would be. */
  askStart(p: Principal, sessionId: string, kind: GrantKind): Promise<Reply<AskStart>>;
  mergeStart(p: Principal, id: string, m: Pick<MutateRequest, "name" | "args" | "idem">): Promise<Reply<{ result: ResultRow; replay: MutateReply | null }>>;
  /** The merge (of `head`) or revert `p` is about to ask GitHub for, so the webhook of it is theirs and nobody else begins one; null: GitHub refused, it is off. */
  mergeIntent(p: Principal, id: string, intent: { head: string } | "revert" | null): Promise<Reply<object>>;
  overview(p: Principal): Promise<Overview>;
  /** What `sessionId` starts from; null unless `p` is its own agent. */
  start(p: Principal, sessionId: string): Promise<Start | null>;
  /** A thread's page as a person sees it (design 026 4.3); null when `p` may not see the thread. */
  page(p: Principal, sessionId: string): Promise<Page | null>;
  /** The links in a thread and to it, and its highlights (links.ts); null when `p` may not see the thread. */
  links(p: Principal, sessionId: string): Promise<ThreadLinks | null>;
  /** tell_track, for a runner from before: the thread the caller is under. */
  trackAgent(p: Principal): Promise<string | null>;
  /** The `doc` row of the top-level thread above `id` (a `cs_`, or the `trk_` of the track it was); an agent cannot read it from the feed. */
  doc(p: Principal, id: string): Promise<Row | null>;
  docRevisions(p: Principal, id: string, rev?: number): Promise<DocRev[]>;
  review(p: Principal, resultId: string): Promise<ReviewRow | null>;

  // schedules (design 027 8.3)
  listSchedules(p: Principal, q: SchedulesQuery): Promise<Reply<{ schedules: Schedule[]; nextCursor: string | null }>>;
  getSchedule(p: Principal, sessionId: string, id: string): Promise<Reply<{ schedule: Schedule }>>;
  listRuns(p: Principal, sessionId: string, id: string, q: RunsQuery): Promise<Reply<{ runs: ScheduleRun[]; nextCursor: string | null }>>;
  getRun(p: Principal, sessionId: string, id: string, runId: string): Promise<Reply<{ run: ScheduleRun }>>;
  /** The edge only: a member left the organization, and the schedules in their threads stop. */
  memberLeft(member: string): Promise<void>;

  // bots (design 028 7)
  listBots(p: Principal, q: { limit?: number; cursor?: string; archived?: boolean | "all" }): Promise<Reply<{ bots: Bot[]; nextCursor: string | null }>>;
  getBot(p: Principal, id: string): Promise<Reply<{ bot: Bot }>>;
  listConversations(p: Principal, bot: string, q: { limit?: number; cursor?: string }): Promise<Reply<{ conversations: Conversation[]; nextCursor: string | null }>>;
  getConversation(p: Principal, bot: string, key: string): Promise<Reply<{ conversation: Conversation }>>;
  botEvents(p: Principal, bot: string, q: BotEventsQuery): Promise<Reply<{ events: BotEvent[]; cursor: string; hasMore: boolean }>>;
  botNeeds(p: Principal, bot: string, conversation?: string): Promise<Reply<{ needs: BotNeed[] }>>;
  botDoc(p: Principal, bot: string): Promise<Reply<{ doc: BotDoc }>>;
  botUses(p: Principal, bot: string, q: { limit?: number; cursor?: string }): Promise<Reply<{ uses: BotUse[]; nextCursor: string | null; observedSince: string }>>;
  /** What a published bot can use, for its owner. */
  botGrants(p: Principal, bot: string): Promise<Reply<BotGrants>>;
  writeGrant(p: Principal, w: GrantWrite, edge: { idem?: string }): Promise<Reply<BotGrants & { replayed: boolean }>>;
  /** The same for anyone it talks to: by name, with who made it. */
  botCard(p: Principal, bot: string): Promise<Reply<{ card: BotCard }>>;
  /** The cards of the published bots the caller may talk to now, their own among them, the newest first. */
  listBotCards(p: Principal, q: { limit?: number; cursor?: string }): Promise<Reply<{ cards: BotCard[]; nextCursor: string | null }>>;
  /**
   * Whether the caller may do this about the bot's own app in Slack or on GitHub, which only a published bot has
   * (designs 031 7, 034 5); the app itself is the Slack actor's, or the Account's. `add` and `remove` are its owner's; a bot that ended or is suspended can still have its app removed.
   * `adds`: whether the caller may add it, now. `machine`: the Computer it is on.
   */
  botForOwnApp(p: Principal, bot: string, at: BotAppAt, act: BotAppAct): Promise<Reply<{ name: string; adds: boolean; machine: string }>>;
  /** For the Account object alone: the bot acts on GitHub through another App now. Its Computer is told until it has heard, and takes back what the bot was handed before. */
  botActsAsAnother(bot: string): Promise<void>;
  /**
   * Takes a message from Slack into the conversation it is in, made if there is none (design 031 6.2). `p`: the member who wrote it.
   * Refused for each message whose writer may not talk to the bot (`not_in_audience`), or when the bot takes none.
   */
  takeFromSlack(p: Principal, m: SlackMessage): Promise<Reply<TakenFromSlack>>;
  /** The Slack actor only: why the bot takes no message of this member's now, null where it does; `member` null for a Slack user linked to none. */
  closedTo(bot: string, member: string | null): Promise<Closed | null>;
  /** Every write of the bots API, under one `Idempotency-Key` rule. */
  writeBot(p: Principal, w: BotWrite, edge: { idem?: string; trace?: string; person?: CreateSession["person"]; analyticsUserId?: string }): Promise<Reply<BotWritten & { replayed: boolean }>>;

  // the occurrence stream
  occurrences(p: Principal, q: { after?: string; limit?: number }): Promise<{ entries: Occurrence[]; to: string } | { reset: true; cursor: null }>;

  // arrows in
  acceptSummary(pub: SummaryPub): Promise<{ accepted: boolean; revision: number }>;
  acceptMachine(pub: MachinePub): Promise<{ accepted: boolean }>;
  acceptPull(pub: PullPub): Promise<void>;
  /** SessionLog, when it holds none; and whoever is told of a bot and needs its Computer. */
  access(sessionId: string): Promise<Access | null>;
  /** Whom a session acts as: asked at each use, by whatever decides what it may use (auth/subject.ts). */
  subjectOf(sessionId: string): Promise<Subject>;
  /** The Computer only, for its models: the member whose published bot a session acts as while that takes messages, else null. */
  ownerOfBot(sessionId: string): Promise<string | null>;
  /**
   * With whose reach the platform acts on a repository a session names: the organization's (`org`) for a person's thread,
   * and for a published bot's or one beneath it only what that bot was given; else why there is none.
   */
  reachOf(sessionId: string, fullName: string, rights: RepositoryRights): Promise<"org" | GivenRepository | { none: Closed | "not_given" }>;
  /** Computer only. */
  forHost(machine: string): Promise<{ sessions: { sessionId: string; access: Access; surfaces: SessionSurface[] }[]; admins: string[]; knowledge: string | null; ci: OrgCiSettings }>;
  /** SessionLog only: a surface a message was first written from (an API key's, `opc`'s), connected to the session (design 022 3.1). */
  addSurface(sessionId: string, surface: SurfaceSpec): Promise<void>;
  /** The edge and the Computer: what a session used, once it has. Nothing is written for one that is beneath no bot. */
  recordUses(sessionId: string, uses: UsedEntry[]): Promise<void>;
  /** The CI queue (work 168) only: the organization's CI settings. */
  ciSettings(): Promise<OrgCiSettings>;
  /** Work 224: every machine of the organization, the first one first. */
  machines(): Promise<OrgMachine[]>;
  /** Work 224: the operator's per-organization flag for extra machines. */
  setMachinesAllowed(allowed: boolean): Promise<OrgMachinesSettings>;
  /** Computer only: whether a member (`usr_…`) is an admin, as Org last saw them (a session secret's owner rule in Slack). */
  isAdmin(member: string): Promise<boolean>;
  repository(p: Principal): Promise<Repository | null>;
  setRepository(p: Principal, body: RepositoryChoice): Promise<Reply<{ repository: Repository }>>;
  /** `GET /work/repositories`: what the organization's GitHub installations grant. */
  repositories(p: Principal, q: RepositoriesQuery): Promise<Reply<{ installations: GrantingInstallation[] }>>;
  /** The Slack actor only: `slack:` sessions now owned by a member. */
  linkPerson(from: string, to: string): Promise<void>;
  /** For an operator (Computer's operator status): the owed calls that ran out of tries. */
  dead(): Promise<Dead[]>;

  // attachments (work 126, org/attachments.ts)
  /** `PUT …/attachments/{id}`, before any byte is sent: the row, `uploading`. `created: false`: the same row again. */
  attachmentCreate(p: Principal, sessionId: string, id: string, spec: AttachmentSpec): Promise<Reply<{ attachment: Attachment; created: boolean }>>;
  /** `POST …/complete` saw the object in the store: the row is `ready`, or `attached` when tied to an event (design 022), by its creator only. */
  attachmentReady(p: Principal, id: string, etag: string): Promise<Reply<{ attachment: Attachment }>>;
  /** `POST …/fail`, the session's own agent's (design 022, 5.1): the row is `failed`, made from the body when there is none. */
  attachmentFail(p: Principal, sessionId: string, id: string, failure: AttachmentFailure): Promise<Reply<{ attachment: Attachment }>>;
  attachmentRead(p: Principal, sessionId: string, id: string): Promise<Reply<{ attachment: Attachment }>>;
  attachmentList(p: Principal, sessionId: string): Promise<Reply<{ attachments: Attachment[] }>>;
  attachmentDelete(p: Principal, sessionId: string, id: string): Promise<Reply<Record<never, never>>>;
  /** Before `SessionLog.accept` of a turn naming attachments: all or none are `attached`; what the turn carries. */
  attachmentReserve(p: Principal, sessionId: string, turnId: string, messageId: string | null, ids: string[]): Promise<Reply<{ attachments: AttachmentMeta[] }>>;
}

// ------------------------------------------------------------------ the knowledge repository (org/repository.ts)

/** The last page a listing reads: 10,000 repositories an installation. */
export const GRANTED_PAGES_MAX = 100;

/** Why the repository cannot be read. A stable code. */
export type RepositoryProblem =
  | "installation_removed"
  | "installation_suspended"
  | "repository_not_found"
  | "branch_not_found"
  | "access_denied"
  | "github_app_not_configured";

/** The knowledge repository setting, as the API shows it. */
export interface Repository {
  installationId: string;
  owner: string;
  name: string;
  branch: string;
  problem: RepositoryProblem | null;
  problemMessage: string | null;
}

/** What `PUT /work/repository` asks for; the branch defaults to the repository's default branch. */
export interface RepositoryChoice {
  installationId: string;
  owner: string;
  name: string;
  branch?: string;
}

/** A repository an installation grants, as the picker lists it. */
export interface GrantedRepository {
  id: number;
  owner: string;
  name: string;
  private: boolean;
  defaultBranch: string;
  pushedAt: string | null;
}

/** One of the organization's active GitHub installations, with a page of what it grants. */
export interface GrantingInstallation {
  id: string;
  accountLogin: string;
  accountType: string;
  settingsUrl: string;
  repositories: GrantedRepository[];
  nextPage: number | null;
  /** All the repositories it grants, as GitHub counts them; null when unknown. */
  totalCount: number | null;
  truncated: boolean;
  problem: RepositoryProblem | null;
  problemMessage: string | null;
}

export interface RepositoriesQuery {
  installationId?: string;
  page?: number;
}

/** The cause of the turn that answers one need from its card: the message it brings answers no other (`rule:reply`). */
export const answerCause = (needId: string): string => `answer:${needId}`;
export const answersOne = (cause: string | null | undefined): boolean => cause?.startsWith("answer:") ?? false;
