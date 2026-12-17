// The feed's rows (spec section 35.1: `{ kind, id, version, …fields in camelCase }`).
// The rows of areas and work (design 025 section 8.5) stand beside the rows of tracks and threads
// until the cutover; their times are instants, never numbers.

import type { MutationName } from "./mutation-table.js";
import type { Session } from "./session-objects.js";
import type { Part } from "./work-state.js";

/** A principal as rows name it: `usr_…`, `agent:<session id>`, `rule:<name>`, `platform`. */
export type By = string;

/** ISO 8601 with offset: every time on a row of areas and work, and in the arguments of their mutations. */
export type Instant = string;

interface RowBase<K extends string> {
  kind: K;
  id: string;
  version: number;
}

export interface InboxEntry {
  id: string;
  /** turn | answer | dismiss | interrupt | settings */
  kind: string;
  by: By;
  at: string;
  text: string | null;
  /** Set when the host refused the entry: its code. */
  error: string | null;
  /** The host's words for the person when it refused the entry; absent on rows from before it was carried. */
  message?: string | null;
}

export interface SessionRow extends RowBase<"session">, Omit<Session, "id"> {
  titleBy: By | null;
  agentTitle: string | null;
  lastAgentSeq: number;
  blocked: boolean;
  inbox: InboxEntry[];
  machine: string;
  role: null | "track" | "start";
  // The fields of areas and work (design 025 section 8.5). Absent on a row from a server that
  // still speaks tracks and threads; always present, and no longer optional, from the cutover.
  /** The work the session belongs to; null for an area's session and its helpers. */
  workId?: string | null;
  /** The session that started a helper; null otherwise. */
  parentSession?: string | null;
  /** A helper that is finished with; null while open. */
  closedAt?: Instant | null;
  /** `partOf()`, written by the feed's encoder. */
  part?: Part;
  lastExchange?: LastExchange | null;
}

/**
 * A person's last words to a session and the first line of the reply. Only a person's input starts
 * a new one: a turn started by a digest, a hand-on or the platform never replaces `input` and never
 * fills `reply`.
 */
export interface LastExchange {
  turnId: string;
  /** The last input a person authored: its first 300 characters, on one line. */
  input: string;
  /** That person. */
  by: By;
  /** The first line of the first assistant text after it, at most 300 characters. */
  reply: string | null;
  /**
   * received: the log accepted the input. starting: a machine is being claimed or woken.
   * working: the turn runs. replied: the first assistant text exists.
   */
  state: "received" | "starting" | "working" | "replied" | "failed";
}

/** `id` is the session's id. Times are epoch milliseconds. */
export interface PlaceRow extends RowBase<"place"> {
  sessionId: string;
  trackId: string | null;
  position: number;
  placedBy: By;
  parentSession: string | null;
  doneAt: number | null;
  outcome: string | null;
  doneBy: By | null;
  keep: boolean;
  broughtBackAt: number | null;
  earlierAt: number | null;
  readySeq: number | null;
  readyWhat: string | null;
  readyResult: string | null;
  attention: string | null;
}

export interface TrackRow extends RowBase<"track"> {
  owner: string;
  name: string | null;
  nameBy: By | null;
  formerNames: string[];
  stand: string | null;
  standAt: number | null;
  agentSession: string;
  position: number;
  keep: boolean;
  doneAt: number | null;
  outcome: string | null;
  createdBy: By;
}

export type ResultKind = "pr" | "changes" | "preview" | "file" | "document" | "device";

export interface ResultRow extends RowBase<"result"> {
  sessionId: string;
  /** The table's `kind` column: a row's `kind` is its table, so the column travels as `type`. */
  type: ResultKind;
  /** A pull request's URL, a preview's URL, a file's path. */
  ref: string;
  title: string | null;
  /** pr: open | merged | closed; preview: running | stopped. */
  state: string | null;
  stateAt: number | null;
  /** The agent's own notes on the result (`result.add`). */
  meta: Record<string, unknown> | null;
  /** A `pr` result: what the platform knows of the pull request. Null until GitHub has said anything. */
  pull: PullRecord | null;
  /** Absent until the cutover, as the fields added to a session row are. */
  createdAt?: Instant | null;
}

export type MergeMethod = "squash" | "merge" | "rebase";

/** A pull request as GitHub reported it, and the merge or revert made of it from the surface. Times are ms. */
export interface PullRecord {
  /** The head commit, whether it is a draft, and the conclusion of the last check suite completed on that head. */
  head?: string | null;
  draft?: boolean | null;
  checks?: string | null;
  /** A merge or revert a person began here and GitHub has not answered yet. */
  merging?: { by: string; at: number; head: string };
  reverting?: { by: string; at: number };
  /** A merge made here. `op`: the row of its line. `method` is null until known. */
  merge?: { by: string; at: number; method: MergeMethod | null; base: string | null; sha: string | null; branchDeleted: boolean; op: string };
  /** The revert of that merge: its pull request, merged or left open (`why`, in GitHub's words). */
  revert?: { number: number; url: string; merged: boolean; by: string; at: number; why: string | null };
}

export type ProposalKind = "done" | "wrap" | "move" | "edit";

export interface ProposalRow extends RowBase<"proposal"> {
  /** The table's `kind` column, as on a result. */
  type: ProposalKind;
  /** A session id or a track id. */
  target: string;
  by: By;
  what: string | null;
  args: Record<string, unknown> | null;
  state: "open" | "accepted" | "dismissed" | "void";
  atSeq: number | null;
}

/** `id` is the track's id. */
export interface DocRow extends RowBase<"doc"> {
  trackId: string;
  rev: number;
  text: string;
  /** Line ranges a person wrote: `[{ from, to, by }]`. */
  spans: { from: number; to: number; by: By }[];
}

/** Line ranges of a text that a person wrote. */
export type Span = { from: number; to: number; by: By };

/** `ar_…`. A lasting container of work, with one owner. */
export interface AreaRow extends RowBase<"area"> {
  owner: string;
  name: string;
  /** The "held to" line: what the area is for. */
  heldTo: string | null;
  /** Given to every session started in the area. */
  instructions: string;
  /** Who set the name and the "held to" line last. */
  nameBy: By | null;
  heldBy: By | null;
  /** The area's session; null until the area is first used. */
  sessionId: string | null;
  isDefault: boolean;
  archivedAt: Instant | null;
  createdAt: Instant;
}

export type Phase = "working_out" | "doing";

/**
 * What work waits for. `on.result`: the result reaches `state`, or changes at all when none is
 * named. `on.work`: it is finished or ended. `on.ask`: it is closed.
 */
export type Wait = { line: string; at?: Instant; on?: { result: string; state?: string } | { work: string } | { ask: string } };

/** Steps done of steps planned, as `work.report` takes them; a row carries `measureDone` and `measureOf`. */
export type Measure = { done: number; of: number };

/**
 * `wk_…`: `wk_` and the suffix of its session's id (`workIdOf`). It has no status: its state is
 * `workState()` of the facts here and beside it.
 */
export interface WorkRow extends RowBase<"work"> {
  areaId: string;
  /** Who put it in this area, when a person did; null otherwise. */
  placedBy: By | null;
  /** The work's session; it never changes. */
  sessionId: string;
  title: string | null;
  titleBy: By | null;
  /** The standing: aim, stands at, next, and when the person hears next. */
  aim: string | null;
  stands: string | null;
  next: string | null;
  hearNextAt: Instant | null;
  /** The time a wait ends, when it has one. */
  waitAt: Instant | null;
  /** Null when not waiting. */
  wait: Wait | null;
  /** Both null when steps are not counted. */
  measureDone: number | null;
  measureOf: number | null;
  phase: Phase | null;
  /** When the standing last changed (report, finish, reopen). */
  stateAt: Instant | null;
  finishedAt: Instant | null;
  finishLine: string | null;
  /** The result `finish` named as the thing to look at. */
  finishResult: string | null;
  endedAt: Instant | null;
  endedAs: "done" | "dropped" | null;
  /** A person's "never lapse". */
  keep: boolean;
  /** A flag beside the state, not a state. */
  lapsedAt: Instant | null;
  /** Its order within its area. */
  position: number;
  createdAt: Instant;
  createdBy: By;
}

/** The kinds of ask an agent raises. The product's own is `attention`. (`AskKind` is a session's own ask's kind.) */
export type OrgAskKind = "choose" | "approve" | "provide" | "look";

/** What happens to an ask left alone. `choice`: an option's id. */
export type IfLeft = { wait: true } | { at: Instant; choice: string };

/** A mutation an option carries, run when the option is chosen. Ids of rows it would create are left out. */
export type Apply = { name: "work.end" | "work.move" | "area.create" | "notes.save" | "work.start"; args: Record<string, unknown> };

/** The answer to an Org ask. (`Answer` is the answer to a session's own ask.) */
export type AskAnswer = { choice?: string; text?: string; attachment?: string };

export type AskOption = { id: string; label: string; detail?: string; undoable?: boolean; apply?: Apply };

/** `ask_…`. Exactly one of `workId` and `areaId` is set: an ask about work, or one by an area's session. */
export interface AskRow extends RowBase<"ask"> {
  workId: string | null;
  areaId: string | null;
  /** The session that raised it; for a product ask, the session it is about. */
  sessionId: string;
  /** The addressee: the area's owner. */
  forMember: string;
  by: By;
  source: "agent" | "product";
  /** The table's `kind` column, as on a result. */
  type: OrgAskKind | "attention";
  /** Product asks only. */
  cause: "failed" | "machine_gone" | "quiet" | "stalled" | "turns_refused" | null;
  line: string;
  /** What it blocks. */
  why: string;
  /**
   * choose: 2 to 4. approve: exactly two, ids `approve` and `decline`. attention: a subset of
   * `retry` | `stop` | `leave` | `drop`. provide, look: empty.
   */
  options: AskOption[];
  /** provide only. */
  accepts: "text" | "file" | null;
  /** look only: a result id; null means the work itself. */
  look: string | null;
  /** An option's id; null for provide and look. */
  recommend: string | null;
  ifLeft: IfLeft;
  /** Null when `ifLeft` is `{ wait: true }`. */
  dueAt: Instant | null;
  /** A suggestion: nothing waits on it. */
  quiet: boolean;
  state: "open" | "answered" | "defaulted" | "withdrawn" | "void";
  answer: AskAnswer | null;
  answeredBy: By | null;
  voidReason: string | null;
  openedAt: Instant;
  closedAt: Instant | null;
}

/** `id` is `<member>:<subject>`; the subject is an area's id or a work's id. `at` is stamped by Org. */
export interface SeenRow extends RowBase<"seen"> {
  member: string;
  subject: string;
  at: Instant;
  /** The `at` of the visit before this one. */
  prevAt: Instant | null;
}

/** `id` is the area's id. */
export interface NotesRow extends RowBase<"notes"> {
  areaId: string;
  rev: number;
  text: string;
  spans: Span[];
}

/** A revision of an area's notes, as `GET /work/areas/{areaId}/notes/revisions` lists them. Not a feed row. */
export interface NotesRevision {
  areaId: string;
  rev: number;
  by: By;
  at: Instant;
  text: string;
}

/** `id` is `<member>:<sessionId>`. */
export interface ReadRow extends RowBase<"read"> {
  member: string;
  sessionId: string;
  readSeq: number;
}

/** `id` is `<member>:<key>`. */
export interface PrefRow extends RowBase<"pref"> {
  member: string;
  key: string;
  value: unknown;
}

export interface MachineRow extends RowBase<"machine"> {
  state: string;
  revision: number;
}

export interface OpRow extends RowBase<"op"> {
  at: number;
  by: By;
  name: MutationName;
  args: Record<string, unknown>;
  inverse: unknown;
  fields: unknown;
  sessionId: string | null;
  trackId: string | null;
  atSeq: number | null;
  undoneBy: string | null;
  // Absent until the cutover, as the fields added to a session row are.
  /** The work and the area the change was about, as they were at the time. */
  workId?: string | null;
  areaId?: string | null;
  /** The turn that caused it. */
  cause?: { session: string; turn: string } | null;
  /** The ask whose answer or default applied it. */
  causeAsk?: string | null;
  /** An agent's one line of reason. */
  why?: string | null;
  /** Listed under "Decided without asking". */
  unasked?: boolean;
}

export type Row =
  | SessionRow
  | PlaceRow
  | TrackRow
  | ResultRow
  | ProposalRow
  | DocRow
  | ReadRow
  | PrefRow
  | MachineRow
  | OpRow
  | AreaRow
  | WorkRow
  | AskRow
  | SeenRow
  | NotesRow;
export type RowKind = Row["kind"];
export type RowOf<K extends RowKind> = Extract<Row, { kind: K }>;

export const ROW_KINDS = ["session", "place", "track", "result", "proposal", "doc", "read", "pref", "machine", "op", "area", "work", "ask", "seen", "notes"] as const satisfies readonly RowKind[];
