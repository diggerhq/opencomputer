// The bodies of the HTTP API (spec section 37) as a client sees them; no runtime code here.

import type { PlaceRow, ResultRow, Row, SessionRow, TrackRow } from "./feed-rows.js";
import type { AccessInput, ApiEvent, Schedule, ScheduleAction, ScheduleRun, ScheduleRunStatus, ScheduleStatus, ScheduleWhen } from "./session-objects.js";

export interface FeedFrame {
  protocol: 1;
  org: string;
  subject: string;
  /** null for a snapshot: the reader replaces every row it holds with `rows`. */
  from: string | null;
  to: string;
  more: boolean;
  rows: Row[];
  gone: { kind: string; id: string }[];
  /** The feed version `to` names: a mutation is confirmed once the feed reaches the `version` of its reply. */
  version: number;
  /** `earlier`: every thread out of the snapshot (aged, or Done and not kept). `parentEarlier`: those of them under each parent. `doneEarlier`: the top-level ones that are Done. `trackEarlier` is always empty: tracks are gone. */
  counts?: { earlier: number; trackEarlier: Record<string, number>; parentEarlier?: Record<string, number>; doneEarlier?: number };
  /** Set by the client, never by the server: the rows held on the device, shown until the server answers. */
  held?: true;
}

export type ErrorCode = "refused" | "not_found" | "taken" | "conflict" | "idempotency_conflict" | "principal_mismatch" | "reset" | (string & {});

/** Every 4xx and 5xx body. A `reset` (409) carries `cursor`, and `seq` for a session's events. */
export interface ErrorBody {
  error: { code: ErrorCode; reason?: string; message?: string; cursor?: string | null; seq?: number; [field: string]: unknown };
}

export interface MutateOk {
  protocol: 1;
  /** The feed version that holds the effect. */
  version: number;
  value?: unknown;
  /** The operation it wrote, if it wrote one: what `undo` takes back. */
  opId?: string;
}

/**
 * `GET /sessions/{id}/events?after=<cursor>&tailTurns&limit`, and Inspect's `callId` (the events of one tool
 * call), `before` (an events cursor or a seq: the page before it, in seq order) and `raw`.
 */
export interface EventPage {
  events: ApiEvent[];
  lastSeq: number;
  /** More after the page; with `before`, more before it. */
  hasMore: boolean;
  /** The cursor after the last event returned. */
  cursor: string;
  earlierTurns?: unknown[] | null;
  /** With `before`: the `before` of the page before this one; null at the log's start. */
  earlier?: string | null;
  /** Events whose data could not be read (its stored blob is gone): in `events` with `data: null`. */
  gaps?: EventGap[];
  /** Echoed when `raw` was asked: the read folds nothing either way. */
  raw?: true;
}

export interface EventGap {
  seq: number;
  reason: "blob_missing" | (string & {});
}

export interface UsageTokens {
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
}

/** `GET /sessions/{id}/usage`: tokens per turn and in total, summed on read; never money. */
export interface UsageReply {
  usage: {
    total: UsageTokens & { turns: number };
    /** The newest turns (at most 200), in seq order. */
    turns: (UsageTokens & { turnId: string; status: string; startedAt: string | null; endedAt: string | null; model: string | null })[];
    /** There are older turns than `turns` (they are counted in `total`). */
    more: boolean;
  };
  lastSeq: number;
}

/** `GET /sessions/{id}/computer`: the machine the session runs on and its runner there; it never wakes the machine. */
export interface ComputerReply {
  computer: {
    /** null when the organization has no computer. `shared`: the organization's one machine, not this thread's alone. */
    machine: {
      state: "provisioning" | "ready" | "parked" | "waking" | "failed" | "deleting" | (string & {});
      connected: boolean;
      vcpus: number;
      memoryGiB: number;
      diskGiB: number;
      lastError: string | null;
      createdAt: string;
      updatedAt: string;
      shared: true;
    } | null;
    /** null when the machine holds no runner row for the session. */
    thread: { runner: string | null; activeTurnId: string | null; model: string | null; effort: string | null; mode: string | null; workspace: string } | null;
  };
}

/** `GET /sessions?archived=all&parent&bot&q&status&order&cursor&limit`: each session as the feed has it, parent and Done included. */
export interface SessionsPage {
  sessions: Omit<SessionRow, "kind" | "version">[];
  nextCursor: string | null;
}

/** `GET /work/threads?earlier&done&track&before&limit`. `done=1`: only Done threads; `done=0`: only the others. */
export interface ThreadsPage {
  rows: (SessionRow | PlaceRow | ResultRow)[];
  next: string | null;
}

/** `PUT /sessions/{id}/workspace/archive`: what was written to `workspace/{path}`. */
export interface UploadReply {
  upload: { path: string; files: number; bytes: number; replaced: unknown };
}

/** `GET /work/search?q&limit`. */
export interface SearchReply {
  rows: (SessionRow | PlaceRow | TrackRow | ResultRow)[];
}

export interface CreateSessionBody {
  /** A `cs_` id; made by the client so a retry lands on the same session. */
  id?: string;
  /** Absent: no first turn yet, so files can be uploaded before the first message (`opc new --push`). */
  input?: string;
  /** The first turn's `tn_` id. */
  turnId?: string;
  /** The thread it starts under (design 026 5.5); null or absent, at the top level. */
  parent?: string | null;
  /** Start it as a bot, which is at the top level. */
  bot?: boolean;
  trackId?: string | null;
  role?: "start";
  model?: string;
  effort?: string;
  mode?: string;
  /** Absent: the organization's `apiAccessDefault`. */
  access?: AccessInput;
  /** Ids of `ready` attachments (work 126), at most `ATTACHMENTS_PER_MESSAGE`. */
  attachments?: string[];
}

/** `POST /sessions/{id}/schedules`. */
export interface CreateScheduleBody {
  when: Exclude<ScheduleWhen, { type: "event" }>;
  action: ScheduleAction;
  /** The instruction, 1 to 10,000 characters. */
  input: string;
  /** Default: `skip`. */
  overlap?: Schedule["overlap"];
  endsAt?: string | null;
}

/** `PATCH /sessions/{id}/schedules/{scheduleId}`: at least one. `status` pauses or resumes. */
export type UpdateScheduleBody = Partial<CreateScheduleBody> & { status?: "active" | "paused" };

/** The reply to a write. `opId`: what `undo` takes back; null when nothing changed. */
export interface ScheduleChange {
  schedule: Schedule;
  opId: string | null;
  version: number;
  /** The reply an earlier request with this idempotency key got. */
  duplicate: boolean;
}

export interface ScheduleRunMade extends Omit<ScheduleChange, "schedule"> {
  run: ScheduleRun;
}

/** `status` defaults to those not ended; `limit` to 50, at most 100. */
export interface SchedulesQuery {
  status?: ScheduleStatus[];
  limit?: number;
  cursor?: string;
}

export interface ScheduleRunsQuery {
  status?: ScheduleRunStatus[];
  limit?: number;
  cursor?: string;
}

/** A change of a session's model, effort or mode (`PATCH /sessions/{id}`, spec 19.1). */
export type SettingsPatch = { model?: string; effort?: string; mode?: string };

/** `GET /capabilities`: what a session may be started with or changed to. */
export interface Capabilities {
  models: { id: string; name: string; efforts: string[]; default: boolean }[];
  modes: string[];
  /** `attachments`: the deployment has a store for files (work 126). An older server does not say: read a missing value as true. */
  features: { steer: boolean; attachments?: boolean };
}
