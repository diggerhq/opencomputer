// The feed's rows (spec section 35.1: `{ kind, id, version, …fields in camelCase }`).

import type { BotProposal } from "./bot-objects.js";
import type { MutationName, NeedOption } from "./mutation-table.js";
import type { RunOf, Schedule, Session, TurnCause } from "./session-objects.js";

/** A principal as rows name it: `usr_…`, `agent:<session id>`, `rule:<name>`, `platform`. */
export type By = string;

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
  /**
   * The last event that was news: what the agent said or asked, not a turn that ended with nothing to say and no person
   * in it. What a reader has seen up to is compared with this; `lastText` is what was last said, so it can be older.
   */
  lastAgentSeq: number;
  blocked: boolean;
  inbox: InboxEntry[];
  machine: string;
  /** No longer written once threads have parents (design 026 6.1): null until the field is removed. */
  role: null | "track" | "start";
  // What `place` held, on the thread itself (design 026 6.1, 7.4). Absent on a row from a server that
  // still sends `place` rows: read them through `placed` (derive.ts), which falls back to the place.
  /** The thread it was started under or moved to; null: top-level. */
  parentSession?: string | null;
  /** Where it sorts in its group, newest first: when it was started or last moved, epoch milliseconds. Never its activity. */
  position?: number;
  /** The schedule run it was started for (design 027 8.5); null for any other thread. */
  runOf?: RunOf | null;
  placedBy?: By | null;
  doneAt?: string | null;
  doneBy?: By | null;
  outcome?: string | null;
  keep?: boolean;
  /** A bot (design 028): a top-level thread that does not end. Absent on a row from a server without bots. */
  bot?: boolean;
  /** A published bot, a suspended or ended one too: it is one for life. False on its conversations and on any other thread. Absent on a row from a server without published bots. */
  published?: boolean;
  /** The key a conversation is addressed by beneath its bot (design 028 3.3); null for any other thread. Absent on a row from a server without conversations. */
  conversation?: string | null;
  /** The member it is to look after: its owner, but of a published bot's conversation the person who has it. Null for one that several people have, a thread in a Slack channel. Absent on a row from a server without it. */
  holder?: string | null;
  /** On a bot: the end of its own log when it became one, so what came before can be told from what it did as a bot; null for a bot from its start and for any other thread. Absent on a row from a server without it. */
  botFromSeq?: number | null;
  /** When OpenComputer next wakes a bot in which nothing else has run; null for any other thread. Absent on a row from a server without it. */
  checkAt?: string | null;
  broughtBackAt?: string | null;
  earlierAt?: string | null;
  /** When a top-level thread first had a thread under it or a result: it is listed under Things from then on. Never cleared. */
  thingSince?: string | null;
  /** The id of the track this thread was made from (`trk_…`), for old links and old callers. */
  wasTrack?: string | null;
  /** What stands above its text box; absent on a row from a server without it. */
  page?: ThreadPage;
}

/** What the thread's agent keeps above the text box (`page.set`). */
export interface ThreadPage {
  /** Where the thread stands, in a small subset of markdown. */
  summary: string | null;
  /** When the agent last wrote it, or said it still holds. */
  at: string | null;
  /** Up to three replies a person can press to send. */
  replies: string[];
  /** Since when a person has put it away (`page.dismiss`); null once the agent has something new. */
  hiddenAt: string | null;
}

/** Where a need, a note, a result or a proposal was raised (design 026 5.1): written by the runner, never by the model. */
export interface Anchor {
  /** The sequence number of the tool call's `tool.started` event; the thread's last known one when the runner sent none. */
  atSeq: number;
  /** The harness's id for the tool call; null when the runner sent none. */
  atCall: string | null;
  turnId: string | null;
}

export type NeedState = "open" | "answered" | "withdrawn" | "void";

/**
 * How a need was closed by a person: `option` an index into its options; `via` a pressed choice or words (`need.answer`,
 * or a message in the thread), or `dismiss` on a `void` one put away unanswered (`told` once the agent heard of it).
 */
export interface NeedAnswer {
  option?: number;
  text?: string;
  via: "choice" | "reply" | "dismiss";
  told?: true;
}

/** A question that holds something until a person answers it or its thread withdraws it (design 026 5.2). `id` is `nd_…`. */
export interface NeedRow extends RowBase<"need">, Anchor {
  sessionId: string;
  what: string;
  /** At most four; null: a free reply is wanted. */
  options: NeedOption[] | null;
  /** The option the agent recommends, as an index into `options`. */
  recommend: number | null;
  /** What does not proceed until it is answered. */
  holds: string | null;
  /** The one member it asks; null when it is for whoever has the thread. Absent from an older server. */
  asks?: string | null;
  /** Of a published bot that asks its owner for something it cannot reach: what a yes gives. Absent from an older server. */
  proposal?: BotProposal | null;
  state: NeedState;
  answer: NeedAnswer | null;
  answeredBy: By | null;
  answeredAt: string | null;
  createdAt: string;
}

/** One line to the person, holding nothing (design 026 5.3). Unseen while `atSeq` is past the person's `read.readSeq` of its thread. `id` is `nt_…`. */
export interface NoteRow extends RowBase<"note">, Anchor {
  sessionId: string;
  what: string;
  /** The result it points at. */
  resultId: string | null;
  createdAt: string;
}

/**
 * How one thing sits on a thread's page, where that is not the default (design 026 4.3): no row, visible.
 * The page's, not the thing's: another page may show it differently. `id` is `<sessionId>:<thing>`.
 */
export interface ArrangementRow extends RowBase<"arrangement"> {
  /** The thread whose page it is. */
  sessionId: string;
  /** The thing's id: a result's. */
  thing: string;
  visible: boolean;
  /** Who last set it; null once that is undone. */
  setBy: By | null;
}

/** A passage of a thread someone marked (`highlight.set`), which stays marked for everyone who sees the thread. `id` is `hl_…`. */
export interface HighlightRow extends RowBase<"highlight"> {
  sessionId: string;
  /** The event the passage is in. */
  atSeq: number;
  /** Its words, or their start and end around `…` when it is long. */
  passage: string;
  by: By;
  createdAt: string;
}

/** A schedule of a thread (design 027), as the API's `Schedule` says it. An ended one is not in a snapshot. */
export interface ScheduleRow extends RowBase<"schedule">, Omit<Schedule, "id"> {}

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
  /** The `add_result` call that made it (design 026 5.1); absent on a row from before results were anchored. */
  atSeq?: number | null;
  atCall?: string | null;
  turnId?: string | null;
  createdAt?: string;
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
  /** Of an `edit`, OpenComputer's words for what a yes changes; its author's own are `args.said`, one plain line. */
  what: string | null;
  /** Of an `edit`: `{ baseRev, text, said? }`, `text` being the whole Doc a yes writes. */
  args: Record<string, unknown> | null;
  state: "open" | "accepted" | "dismissed" | "void";
  /** The call that raised it, once the runner sends anchors; before that, the thread's last sequence number. */
  atSeq: number | null;
  atCall?: string | null;
  turnId?: string | null;
}

/** `id` is the track's id; once Docs are keyed by thread (design 026 6.3), the top-level thread's, which `sessionId` then names. */
export interface DocRow extends RowBase<"doc"> {
  trackId: string;
  sessionId?: string;
  rev: number;
  text: string;
  /** Line ranges a person wrote: `[{ from, to, by }]`. */
  spans: { from: number; to: number; by: By }[];
}

/** `id` is the `sessionId` (the feed sends only the member's own); older fakes use `<member>:<sessionId>`. */
export interface ReadRow extends RowBase<"read"> {
  member: string;
  sessionId: string;
  readSeq: number;
}

/** `id` is the `key` (the feed sends only the member's own); older fakes use `<member>:<key>`. */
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
  /** A mutation's name; `route`, where a message sent Elsewhere went (work 182); or `link`, two threads that concern each other. */
  name: MutationName | "route";
  args: Record<string, unknown>;
  inverse: unknown;
  fields: unknown;
  sessionId: string | null;
  trackId: string | null;
  /** The call that made the change, once the runner sends anchors. */
  atSeq: number | null;
  atCall?: string | null;
  turnId?: string | null;
  /** What caused the turn it was made in (`TurnCause`). */
  cause?: TurnCause | null;
  undoneBy: string | null;
}

export type Row = SessionRow | PlaceRow | TrackRow | NeedRow | NoteRow | HighlightRow | ArrangementRow | ScheduleRow | ResultRow | ProposalRow | DocRow | ReadRow | PrefRow | MachineRow | OpRow;
export type RowKind = Row["kind"];
export type RowOf<K extends RowKind> = Extract<Row, { kind: K }>;

export const ROW_KINDS = ["session", "place", "track", "need", "note", "highlight", "arrangement", "schedule", "result", "proposal", "doc", "read", "pref", "machine", "op"] as const satisfies readonly RowKind[];
