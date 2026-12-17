// Org's contract (tracks and threads, spec 35 and 36.1): its RPC methods and the values they pass,
// the session rows and feed rows the edge and other actors hold, and the limits both sides check.

import type { Origin, Session, SessionAccess } from "../../api-objects/objects.js";
import type { Access, Principal } from "../../auth/principal.js";
import type { Dead } from "../../durable/outbox.js";
import type { Reply } from "../../durable/rpc-reply.js";
import type { PublicComputerState } from "../computer/contract.js";
// The protocol number a feed frame and a mutation's reply carry is Live's: one constant (work 171, 3.1).
import type { LIVE_PROTOCOL } from "../live/contract.js";
import type { Summary } from "../session-log/contract.js";
import type { AreasOverview, NotesRead, NotesRevision } from "./area-reads.js";
import type { WorkState } from "./mutations/work-state.js";
import type { Attachment, AttachmentFailure, AttachmentMeta, AttachmentSpec } from "./attachments.js";

export type { Attachment, AttachmentExternal, AttachmentFailure, AttachmentMeta, AttachmentSpec } from "./attachments.js";
export { AGENT_FIELDS, completeRefused, notCreator, urlRefused } from "./attachments.js";
// The object store the API handler signs URLs of (work 126, section 5): Org's, so the route reaches it here.
export { ATTACHMENT_BYTES_MAX } from "./limits.js";
export { attachmentKey, attachmentsOf, type Attachments, type AttachmentsEnv } from "../../attachments/store.js";

/** The mutation table: the API's `/work` routes match it (org/mutations/table.ts, which the SDK copies). */
export { EDGE_MUTATIONS, matchMutation } from "./mutations/table.js";
export { isAreaId, isAskId, isWorkId } from "./area-records.js";

/** The `session` feed row and the API's object (spec 35.1): today's `Session` and Org's fields. */
export interface SessionRow extends Session {
  titleBy: string | null;
  agentTitle: string | null;
  lastAgentSeq: number;
  blocked: boolean;
  inbox: Summary["inbox"];
  /** The last line a person said to it and its reply, from the log's summary (design 025 section 8.5); null until a person said one. */
  lastExchange?: Summary["lastExchange"];
  machine: string;
  role: "track" | "start" | null;
  /** Among areas and work (design 025, section 8.5): the work it is in, the session that started it, when a helper was closed, and its part. `part` is absent on a session that has none. */
  workId?: string | null;
  parentSession?: string | null;
  closedAt?: string | null;
  part?: "area" | "work" | "helper";
}

/** A feed row: `{ kind, id, version, …the table's fields in camelCase }`. `audience` only between actors. */
export type Row = { kind: string; id: string; version: number; audience?: string; [field: string]: unknown };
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
export type DocRev = { trackId: string; rev: number; by: string; at: string; text: string };

export type MachineState = PublicComputerState;
export type RoleSpec = { name: "track"; trackId: string } | { name: "start" };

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
  trackId?: string;
  /** The agent caller's own session; set by the edge, never read from a request's body. */
  parent?: string;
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
  /** CI runners (work 168, org/ci-settings.ts). */
  ci: OrgCiSettings;
}
/** Whether `runs-on: opencomputer` jobs run on the organization's Computer (Max only), and their overflow. */
export interface OrgCiSettings {
  enabled: boolean;
  /** A job that finds no free slot runs on a Lambda MicroVM, billed from the balance. */
  overflow: boolean;
  /** The month's overflow spend at which overflow stops, in dollars. */
  overflowCapUsd: number;
}
/** `PATCH /settings`: any field, and any field of `ci`. */
export type OrgSettingsPatch = { apiAccessDefault?: OrgSettings["apiAccessDefault"]; ci?: OrgCiSettings };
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
}
export interface SessionPage {
  sessions: SessionRow[];
  nextCursor: string | null;
}


// ------------------------------------------------------------------ Org (36.1)

export type FeedFrame = {
  protocol: typeof LIVE_PROTOCOL;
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
  /** What a snapshot left out: threads in Earlier, and the lapsed and ended work of each area (design 025, section 8.5). */
  counts?: { earlier: number; trackEarlier: Record<string, number>; lapsed?: Record<string, number>; ended?: Record<string, number> };
};
/** What Org publishes to Live on `feed` (spec 40.4): rows and gone entries with their audience. */
export type FeedPush = {
  from: string;
  to: string;
  rows: (Row & { audience: string })[];
  gone: { kind: string; id: string; audience: string }[];
  version: number;
};
export type Occurrence = { n: string; key: string; kind: string; sessionId: string | null; trackId: string | null; by: string | null; at: string };
export type MutateRequest = {
  name: string;
  args: unknown;
  idem?: string;
  trace?: string;
  /** The turn the call was made in (`x-oc-turn`), as its caller says: Org asks the caller's log who wrote it (025, section 8.8). Not part of what a retry must repeat. */
  turn?: string;
  /** A member's or key's name and email, from the edge's credential, never a body's: `Session.owner` of a session the mutation makes (`track.create`'s agent). */
  person?: { name: string | null; email: string | null };
  /** What GitHub did, as the edge saw it, never a body's: `result.merge` and `result.revert` record it (http/api/result-merge.ts). */
  merge?: MergeFacts;
  revert?: RevertFacts;
};
/** What the edge knows and a body cannot claim: a mutation's fourth argument. */
export type EdgeFacts = Pick<MutateRequest, "person" | "merge" | "revert"> & {
  /** The turn the call was made in (`x-oc-turn`), as the caller's log has it (025, section 8.8): every op it writes carries it. */
  cause?: { session: string; turn: string; person: boolean } | null;
  /** The turn `args.said` names, as that session's log has it: `person` when a person wrote it. */
  said?: { session: string; turn: string; person: boolean; origin?: { session: string; turn: string } } | null;
};
/** A merge GitHub made, of the commit `head`. `method` null: the pull request was found merged. */
export type MergeFacts = { number: number; base: string; head: string; method: MergeMethod | null; sha: string | null; branchDeleted: boolean };
/** A merge's revert: its pull request, and whether GitHub merged it (`why` not, in its words). */
export type RevertFacts = { number: number; url: string; title: string; merged: boolean; why: string | null };
export type MutateReply =
  /** `version`: the feed version that holds the effect; a client's feed that reached it shows it. */
  | { protocol: typeof LIVE_PROTOCOL; version: number; value?: unknown }
  | { error: { code: "refused" | "not_found" | "taken" | "conflict" | "idempotency_conflict" | "invalid_request" | "forbidden"; message?: string; reason?: string; [field: string]: unknown } };
/** `GET /work/overview`: the tracks and threads of before areas, and with them what areas and work read (`AreasOverview`, area-reads.ts) until the clients are cut over. */
export type Overview = { tracks: unknown[]; threads: unknown[] } & Partial<AreasOverview>;
export type OverviewQuery = { area?: string; state?: WorkState; limit?: number };
/** `POST /work/tell` (025, section 8.8). `said`: the turn a hand-on carries. */
export type TellRequest = { id: string; to: string; text: string; handOn?: boolean; blocking?: boolean; said?: { session: string; turn: string }; turn?: string; trace?: string };
export type TellReply =
  | { ok: true; id: string; to: { kind: "area" | "work" | "session"; id: string; name: string | null; sessionId: string }; delivery: "delivered" | "queued" | "digest" }
  | { ok: false; code: "not_found" | "refused" | "invalid_request" | "forbidden"; reason?: string; message?: string };
/** One of the reads of areas and work (025, section 8.4, "Reads"; area-reads.ts). */
export type AreaRead =
  | { read: "areas" }
  | { read: "sessions"; area?: string; work?: string; before?: string; limit?: number }
  | { read: "session"; sid: string }
  | { read: "items"; area?: string; state?: "lapsed" | "ended"; before?: string; limit?: number }
  | { read: "item"; workId: string }
  | { read: "results"; area?: string; before?: string; limit?: number }
  | { read: "ops"; session: string; turn: string }
  | { read: "notes"; areaId: string }
  | { read: "notesRevisions"; areaId: string };
/** What a read answers: rows (a page's with `next`), an area's notes or their revisions. Null: what it names is not there for the caller. */
export type AreaReadReply = { rows: Row[]; next?: string | null } | { notes: NotesRead } | { revisions: NotesRevision[] } | null;
export type SlackEcho =
  | { kind: "refused"; threadKey: string; person: string; code: string }
  | { kind: "machine"; state: MachineState; threadKeys: string[] };
export type SummaryPub = {
  sessionId: string;
  revision: number;
  summary: Summary;
  occurrences: { epoch: number; seq: number; kind: string; by: string | null; at: number }[];
};
export type MachinePub = {
  machine: string;
  revision: number;
  state: MachineState;
  previews: { sessionId: string; name: string; url: string }[];
};
/** `head` and `draft`: null when GitHub's object lacked them (they stay as they were). */
/** `checks`: a completed check suite's conclusion for `head`; null on a pull request event. `base`, `sha` (the merge commit): of a merged one. */
export type PullPub = { url: string; state: "open" | "merged" | "closed"; checks: string | null; title: string; at: number; head?: string | null; draft?: boolean | null; base?: string | null; sha?: string | null };

export interface OrgRpc {
  // the directory
  createSession(p: Principal, body: CreateSession): Promise<Reply<{ session: SessionRow; place: PlaceRow | null; duplicate: boolean }>>;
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
  feed(p: Principal, q: { after?: string; kinds?: string[] }): Promise<FeedFrame | { reset: true; cursor: null }>;
  mutate(p: Principal, m: MutateRequest): Promise<MutateReply>;
  threads(p: Principal, q: { earlier?: boolean; trackId?: string; before?: string; limit?: number }): Promise<{ rows: Row[]; next: string | null }>;
  /** One thread's `session`, `place` and `result` rows, as `threads` holds them; null when `p` may not see it. */
  thread(p: Principal, sessionId: string): Promise<{ rows: Row[] } | null>;
  search(p: Principal, q: { q: string; limit?: number }): Promise<{ rows: Row[] }>;
  result(p: Principal, id: string): Promise<ResultRow | null>;
  /** Before the edge merges or reverts a result's pull request: whether `p` may, and the row. `replay`: the reply this request already got (its `Idempotency-Key`), to send again. */
  mergeStart(p: Principal, id: string, m: Pick<MutateRequest, "name" | "args" | "idem">): Promise<Reply<{ result: ResultRow; replay: MutateReply | null }>>;
  /** The merge (of `head`) or revert `p` is about to ask GitHub for, so the webhook of it is theirs and nobody else begins one; null: GitHub refused, it is off. */
  mergeIntent(p: Principal, id: string, intent: { head: string } | "revert" | null): Promise<Reply<object>>;
  /** Null: the area `q` names is not there for the caller. */
  overview(p: Principal, q?: OverviewQuery): Promise<Overview | null>;
  areaRead(p: Principal, q: AreaRead): Promise<AreaReadReply>;
  /** A message from a session's agent to a session it reaches. Not a mutation: it writes no op. */
  tell(p: Principal, m: TellRequest): Promise<TellReply>;
  /** tell_track: the agent session of the caller's track. */
  trackAgent(p: Principal): Promise<string | null>;
  /** A track's `doc` row (doc_read): its agent cannot read it from the feed. */
  doc(p: Principal, trackId: string): Promise<Row | null>;
  docRevisions(p: Principal, trackId: string, rev?: number): Promise<DocRev[]>;
  review(p: Principal, resultId: string): Promise<ReviewRow | null>;

  // the occurrence stream
  occurrences(p: Principal, q: { after?: string; limit?: number }): Promise<{ entries: Occurrence[]; to: string } | { reset: true; cursor: null }>;

  // arrows in
  acceptSummary(pub: SummaryPub): Promise<{ accepted: boolean; revision: number }>;
  acceptMachine(pub: MachinePub): Promise<{ accepted: boolean }>;
  acceptPull(pub: PullPub): Promise<void>;
  /** SessionLog only, when it holds none. */
  access(sessionId: string): Promise<Access | null>;
  /** Computer only. */
  forHost(machine: string): Promise<{ sessions: { sessionId: string; access: Access }[]; admins: string[]; knowledge: string | null; ci: OrgCiSettings }>;
  /** The CI queue (work 168) only: the organization's CI settings. */
  ciSettings(): Promise<OrgCiSettings>;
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
