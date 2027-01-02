// The Computer's session API in the Computer DO (work 084): the session rows, the host's session
// frames, and every HTTP operation that needs the single writer (create, writes) or the rows
// (list, get, /me, tickets). Reads of the log itself (events, turns, asks, subagents) go from the
// route straight to the session's SessionLog (http/api/dispatch.ts) after an `access` check here.
//
// Invariants:
//   - One writer per session: the host (its runner, or its session-writer when no runner runs).
//     This object never writes events, except `SessionLog.recover` under a new epoch when the
//     writer is lost; every frame to the host carries the row's (epoch, lastSeq), so the writer
//     continues at lastSeq + 1 and a stale writer's frames are fenced.
//   - The row mirrors the SessionLog's summary monotonically in (logEpoch, lastSeq): an older
//     summary never overwrites a newer one, so `GET /sessions` never reads the log.
//   - A journal batch is acked only once the SessionLog stored it; batches of one session are
//     appended in arrival order (one promise chain per session).
//   - Every spec to the host carries the row's `sdk_session_id`, the agent's conversation as the runner
//     last reported it (durable-object.ts `report`). Whether it can be resumed is the host's and the
//     runner's to decide; a spec without it starts a new, empty conversation.
//   - Slack sessions are unchanged for users: they get a `cs_` id lazily on delivery, their
//     title/mode/model stay the Slack path's.

import { createHash } from "node:crypto";

import { apiVia, type Access } from "../../auth/principal.js";
import type { DeliveredOutcome, Inbox, InboxEntry, InboxKind } from "../session-log/contract.js";
import type { DeltaPush, LiveRpc } from "../live/contract.js";
import type { ApiOp, ApiReply, ApiRequest, StartSpec } from "./contract.js";
import type { ApiTelemetry, Prepared } from "./telemetry/api.js";
import type { MemberSubscription, RoutedApiSession } from "./held-for-org/model-access/api-session-route.js";
import { type SessionAddress, deliveryRefusal } from "./host-bridge.js";
import { logOf, threadWriterOf } from "../addresses.js";
import { ThreadFeed, type Asked, type Shown } from "./thread-feed.js";
import type { SlackThread, ThreadOpen, ThreadWriterRpc } from "../thread-writer/contract.js";
import { emitter, type Emitter } from "../../telemetry/log-emitter.js";
import type { Sql } from "../../durable/sql.js";
import { owed } from "../../durable/outbox.js";
import type { Ask, LogSummary, SessionSurface } from "../../api-objects/objects.js";
import { DEFAULT_MODE, MODELS, capabilities } from "../../api-objects/capabilities.js";
import { attachmentsOf } from "../../attachments/store.js";
import type { ComputerEdgeEnv } from "./config.js";
import { logBotTurnRefused } from "../../telemetry/bot-turn-refused.js";
import type { ComputerKeys } from "./held-for-org/keys/keys.js";
import type { CalvinApiError, CalvinJournalReport } from "../../host-protocol/api-shapes.js";
import type { CalvinApiAttachment, CalvinApiSurface, CalvinGatewayToHost, CalvinHostToGatewayV4 } from "../../host-protocol/frames.js";
import { type CalvinPerson, personForBot, personForMember } from "../../host-protocol/person.js";
import { inOrder } from "./held-for-org/secrets/secrets-store.js";
import type { SessionSecret } from "../../host-protocol/secrets.js";
import type { CalvinSlackFile } from "../../host-protocol/slack-file.js";
import { parseSessionKey, sessionKey } from "../../host-protocol/session-key.js";
import type { CalvinHarness, CalvinMode, CalvinRoleSpec, CalvinSessionReport, CalvinSessionSpec } from "../../host-protocol/session.js";
import type { PublishedBot } from "../../host-protocol/workspace.js";
import type { AppendResult, EpochTail, SessionLogRpc } from "../session-log/contract.js";
import { isId, isMemberId, isSessionId, mintId } from "../../ids/session-ids.js";
import { slackSessionIdNow } from "../../ids/slack-ids.js";
import { filesOf } from "../../slack-api/file-pass.js";
import { slackTurnOf } from "../../slack-api/turn-input.js";
import { isSlackThread, surfaceOfSession, surfaceOfSpec } from "./telemetry/api.js";
import { TicketTooLongError, mintTicket, validateTicketRequest } from "./held-for-org/keys/tickets.js";
import { type MachineNow, spread } from "./machine/spread.js";

/** A `start` frame's answer from the host: 15 s, then it is let go. */
export const HOST_CALL_TIMEOUT_MS = 15_000;
/**
 * A drained entry's answer from the host. The host holds a write while the session's epoch moves until
 * its adoption commits, up to ~25 s (review r3 P2-2).
 */
export const HOST_CALL_HELD_TIMEOUT_MS = 40_000;
/** A drain waiting for the host is made due by its `hello`; this is the backstop. */
export const HOST_AWAITED_MS = 10 * 60_000;
/**
 * A drain waiting while the organization's machine will not wake (`planRefusal`: a trial with no plan connected):
 * the `hello` of the computer it gets once a plan is connected makes it due; this is the backstop.
 */
export const PLAN_AWAITED_MS = 24 * 60 * 60_000;
/** Waits before each retry of a failed `epochTail` read (review r3 P1-1). */
export const EPOCH_TAIL_RETRY_MS = [250, 1_000, 4_000];
/** A writer silent this long with a turn open, its runner gone, is lost. */
export const RECOVER_AFTER_MS = 60_000;
/** A recovery reads the log's epoch and tries at most this many times. */
const RECOVER_READS = 3;
/** An inbox entry's kind as the host's method (spec 36.3). */
const DRAIN_METHODS: Record<InboxKind, string> = {
  turn: "turns.send",
  answer: "asks.answer",
  dismiss: "asks.dismiss",
  interrupt: "sessions.interrupt",
  settings: "sessions.update",
  compact: "sessions.compact",
  suspend: "sessions.suspend",
  resume: "sessions.resume",
  cancel: "turns.cancel",
  stop: "subagents.stop",
};
/** The entries that spend credits: admitted, and routed to the owner's model, before they go. */
const SPENDS = new Set<InboxKind>(["turn", "compact", "resume"]);
/** A `stale_epoch` batch re-sends the session's `epoch` frame at most this often. */
export const STALE_EPOCH_RESEND_MS = 5_000;
/** Sessions whose last applied summary is kept in memory (applySummary's change check). */
const APPLIED_MAX = 1_024;
/** A journal gap closes the host's socket (it reconnects and resends from the last ack) at most this often. */
export const GAP_CLOSE_INTERVAL_MS = 30_000;
/**
 * Appends of one session out at the log at once. A host sends a batch (512 KiB at most) without waiting for the ack
 * of the one before, and a backlog whole after a relink: this bounds what the log's queue holds of a session. A
 * batch past it is sent when the ones before it are answered.
 */
export const JOURNAL_OUT_MOST = 8;
const TICKETS_PER_MINUTE = 60;
/** Who typed while no host was there is told to it at its `hello`, for this long: a page still typing asks again every 45 s. */
export const PREPARE_WAITS_MS = 5 * 60_000;
const RETRY_COMPUTER_MS = 5_000;

/** The owed call that says a failed `open` to a thread's writer again (thread-feed.ts). */
const THREAD_OPEN = "thread.open";
const openKey = (sessionId: string, surfaceId: string) => `thread-open:${sessionId}:${surfaceId}`;

export interface ApiRow {
  key: string;
  sessionId: string;
  teamId: string;
  channelId: string;
  threadTs: string;
  ownerId: string | null;
  ownerUserId: string | null;
  ownerName: string | null;
  ownerEmail: string | null;
  title: string;
  mode: CalvinMode | null;
  model: string | null;
  effort: string | null;
  speed: string | null;
  status: string | null;
  originType: string;
  originClient: string | null;
  metadata: string | null;
  createdAt: number;
  updatedAt: number;
  activeTurnId: string | null;
  /** The session's role (`RoleSpec` as JSON), from `start`. */
  role: string | null;
  /** The agent's conversation id, as the runner last reported it: a runner started without it begins a new, empty conversation. */
  sdkSessionId: string | null;
  /** The session's surfaces (`SessionSurface[]` as JSON), as Org last gave them; null before it has. */
  surfaces: string | null;
  /** The names of the session's files on the machine (`storageNames`), kept from its first row on. Null: not named yet, and not guessed at. */
  storageDir: string | null;
  codexName: string | null;
  /** The person's folder its workspace is in (`owner.dir` on the spec), kept from its first row on, whoever owns it later. */
  ownerDir: string | null;
  /** What its runner said it takes (`string[]` as JSON). Null: none is known to run, and the next one has the features of its host. */
  runnerFeatures: string | null;
  /** The id of the writer of the session's own Slack thread, from `start` or the Slack object's answer; null: the runner holds the thread. */
  threadWriter: string | null;
  /** The published bot the session runs as (its id), from `start`; null: a person's thread. */
  bot: string | null;
  /** Where the session is in Slack as a published bot's conversation (`Shown` as JSON), from `start`; null for any other. */
  botPlace: string | null;
}

/**
 * The names the computer gives a session's files, from the runner key it is created with: `safeKey` and `codexHome`
 * there (test/host-protocol-9.test.ts holds them equal). Undefined for a key that names no folder. Only a row without
 * names is given them; everything else reads the row, so a session keeps its files when its key changes (design 029).
 */
export function storageNames(key: string): { dir: string; codexName: string } | undefined {
  const dir = key.replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-|-$/g, "");
  return dir ? { dir, codexName: createHash("sha256").update(key).digest("hex").slice(0, 24) } : undefined;
}

/** The person's folder in the path a host reported for a session's workspace, `…/people/<folder>/sessions/<storageDir>`; undefined for any other path. */
export function ownerDirIn(forkPath: string | null, storageDir: string | null): string | undefined {
  const [, dir, session] = /\/people\/([A-Za-z0-9][A-Za-z0-9._-]*)\/sessions\/([^/]+)$/.exec(forkPath ?? "") ?? [];
  return session === storageDir ? dir : undefined;
}

const ROW_SELECT = `SELECT runner_key AS key, session_id AS sessionId, team_id AS teamId, channel_id AS channelId,
  thread_ts AS threadTs, owner_id AS ownerId, owner_user_id AS ownerUserId, owner_name AS ownerName,
  owner_email AS ownerEmail, title, mode, model, effort, speed, status, origin_type AS originType,
  origin_client AS originClient, metadata, created_at AS createdAt, updated_at AS updatedAt,
  active_turn_id AS activeTurnId, role, sdk_session_id AS sdkSessionId, surfaces,
  storage_dir AS storageDir, codex_name AS codexName, owner_dir AS ownerDir, runner_features AS runnerFeatures, thread_writer AS threadWriter, bot, bot_place AS botPlace FROM sessions`;

/**
 * Columns work 084 adds to `sessions` (lifecycle.ts's pattern: added when missing). Objects from before
 * tracks and threads also hold `last_seq`, `log_epoch`, `epoch_start_seq`, `summary`, `api_status`, `archived`,
 * `last_active_at`, `synced_at`, `create_hash`, `aside_ref` and `drivers`, read by nothing (spec 35.4).
 */
const COLUMNS: Array<[string, string]> = [
  ["session_id", "TEXT"],
  // Work 224: the extra machine (`mc_…`) whose host runs the session; null: the organization's first machine.
  ["host_machine", "TEXT"],
  ["origin_type", "TEXT NOT NULL DEFAULT 'slack'"],
  ["origin_client", "TEXT"],
  ["owner_user_id", "TEXT"],
  ["owner_name", "TEXT"],
  ["owner_email", "TEXT"],
  ["effort", "TEXT"],
  ["speed", "TEXT"],
  ["metadata", "TEXT"],
  ["subagents", "INTEGER NOT NULL DEFAULT 0"],
  ["active_turn_id", "TEXT"],
  ["role", "TEXT"],
  // The session's surfaces (design 022 3.1), as JSON: from `start`, Org's `setSurfaces` and `forHost`; sent on each `api` frame.
  ["surfaces", "TEXT"],
  // For a scheduled run's thread: the `cs_…` id of the thread its schedule is on (design 027 5.6), from `start`.
  ["scheduled_by", "TEXT"],
  // The names of the session's files on the machine (design 029 3.1): written with the row and never updated.
  ["storage_dir", "TEXT"],
  ["codex_name", "TEXT"],
  // The person's folder they are in (design 029 3.2): the same, so a thread that gains a member keeps its workspace.
  ["owner_dir", "TEXT"],
  // Of the runner there is now, and gone with it: what one took says nothing of the next (design 029, S5).
  ["runner_features", "TEXT"],
  // The writer of the session's own Slack thread, by id (design 029, S6): the platform's alone, never sent to a host.
  ["thread_writer", "TEXT"],
  // The published bot it runs as (design 031 3.2), from `start`. Whether the bot takes messages now is Org's to say.
  ["bot", "TEXT"],
  // Where it is in Slack as that bot's conversation (design 031 6.2), from `start`: the platform's alone, never sent to a host.
  ["bot_place", "TEXT"],
  // The member whose own plan the published bot runs on (design 031 3.2), from its last route; null: nobody's.
  ["model_seat", "TEXT"],
  // When the session was last sent a frame that starts its runner; null once a runner of it reports itself.
  ["start_sent_at", "INTEGER"],
];

/** How long after such a frame a runner may still be on its way up: its clones are fetched before it first reports. */
export const START_LASTS_MS = 10 * 60_000;

/** What a session's row says of a runner that has gone: it ended, or the host lost it. */
const isGone = (status: string | null | undefined): boolean => status === "stopped" || status === "error";

/** What a report says its runner takes, as `runner_features` keeps it: nothing said is nothing taken, and no runner is null. */
function featuresOf(report: CalvinSessionReport): string | null {
  if (isGone(report.status)) return null;
  return JSON.stringify(Array.isArray(report.features) ? report.features.filter((f) => typeof f === "string").slice(0, 32) : []);
}

export interface SessionsApiDeps {
  sql: SqlStorage;
  /** The same storage as the shared actor module's `Sql`: the drains owed here (spec 36.7). */
  store: Sql;
  env: ComputerEdgeEnv;
  organizationId: () => string;
  /** The connected host, once welcomed; undefined when none is. */
  host: () => object | undefined;
  send: (frame: CalvinGatewayToHost) => boolean;
  /** Resolves the owner's subscription and runner before starting or delivering a turn; `slackUser`: who posted it, for a Slack turn. */
  routeSession?: (session: CalvinSessionSpec, member?: string, slackUser?: string) => Promise<RoutedApiSession>;
  closeHost: (code: number, reason: string) => void;
  /** Starts or wakes the computer (no Slack notice). */
  wake: () => Promise<void>;
  /** The organization's machines as they are now (work 224): absent, the first machine alone, and nothing is placed. */
  machines?: () => MachineNow[] | undefined;
  /** A sleeping burst machine is wanted: every awake one is full (work 224, step 4 wakes it). */
  wantMachine?: (machine: string) => void;
  computerStatus: () => "ready" | "asleep" | "not_set_up";
  /** The subscription this member's threads run on; null when they have none. */
  subscriptionOf?: (member: string) => Promise<MemberSubscription | null>;
  /**
   * Billing's admission for a session's spending entries, asked before the machine is woken or a frame
   * sent (cached); a refusal owes the session's paywall. Throws when billing is unavailable.
   */
  admitted: (row: ApiRow) => Promise<true | { refused: string }>;
  /** Wakes a parked machine for work that is about to come, and keeps a running one from parking (durable-object.ts `wakeAhead`). */
  wakeAhead: () => Promise<Ahead>;
  /** Why the organization's turns are refused before any machine wakes (a trial with no plan connected), in a published bot's words for its session; undefined: they are not. */
  planRefusal?: (ofBot: boolean) => Promise<string | undefined>;
  /**
   * Why the connected host cannot be told of this session truthfully (host-bridge.ts `deliveryRefusal`, `subjectBlocked`);
   * undefined: it can. `bot`: what its frame will name.
   */
  blocked?: (spec: CalvinSessionSpec, bot?: PublishedBot) => string | undefined;
  /** A published bot as a frame names it. */
  publishedBot: (bot: string) => PublishedBot;
  /** The name a published bot has. */
  botName?: (bot: string) => string | null;
  /** A message waits in a session that is `blocked`: its people are told, once. */
  tellHeld?: (sessionId: string) => void;
  /** The calls owed here that are not drains (the Computer's own, on the same outbox). */
  sendOwed: (call: string, body: unknown) => Promise<void>;
  slackPerson: (slackUserId: string) => CalvinPerson;
  linkOfSlack: (slackUserId: string) => string | undefined;
  /** The vault's secrets for a session (secrets-store.ts `forSession`), sent with its `start`. Absent: none. */
  secretsFor?: (row: Pick<ApiRow, "key" | "ownerId" | "ownerUserId" | "bot">) => Promise<SessionSecret[]>;
  /** The number of the secrets' state (secrets-store.ts `rev`), read around `secretsFor`. Absent: sets go without one. */
  secretsRev?: () => number;
  /** Passes to the files a Slack message carries, by file id (slack-api/file-pass.ts). Absent: none are made. */
  filePasses?: (sessionId: string, files: CalvinSlackFile[]) => Promise<Record<string, string>>;
  slackTeamId: () => string | undefined;
  keys: ComputerKeys;
  tunnelId: () => string | null;
  waitUntil: (promise: Promise<unknown>) => void;
  scheduleRecover: (at: number) => Promise<void>;
  setting: (key: string) => string | undefined;
  put: (key: string, value: string) => void;
  /** The machine is torn down, or on its way (a park, a failed start, a deletion): the runners that were on it are gone. */
  machineGone: () => boolean;
  now?: () => number;
  /** A session's SessionLog (actors/addresses.ts `logOf`). Absent: the `SESSION_LOG` binding. */
  log?: (sessionId: string) => SessionLogRpc;
  /** The organization's Live (actors/addresses.ts `liveOf`). */
  live: () => LiveRpc;
  /** A Slack thread's writer, by id (actors/addresses.ts `threadWriterOf`). Absent: the `THREAD_WRITERS` binding. */
  threadWriter?: (id: string) => ThreadWriterRpc;
  /** The claim of the writer of a thread a session holds (design 029, S6): its id, the same for everyone who asks; null when the session does not hold the thread. Absent: no session is fed. */
  threadWriterFor?: (place: SlackThread, sessionId: string, emit: Emitter) => Promise<string | null>;
  /** `start`: the session's harness, the spec's or its owner's (model access's `harnessFor`). */
  chooseHarness?: (row: Pick<ApiRow, "key" | "ownerId" | "ownerUserId" | "bot">, harness?: CalvinHarness) => void;
  /** The Slack user a member linked, for a Slack thread started by one. */
  slackOfMember?: (member: string) => string | undefined | Promise<string | undefined>;
  /** Runs `fn` in one storage transaction. Absent: as is. */
  transaction?: <T>(fn: () => T) => T;
  /** Work 084 instrumentation: rollups and rare events (telemetry/api.ts). Absent: nothing is measured. */
  telemetry?: ApiTelemetry;
  /** Tests: the catalog events' Tinybird POST goes here instead of `fetch`. */
  telemetryFetch?: typeof fetch;
}

/** The machine ahead of work: up or on its way, woken now, kept asleep by billing or a missing plan, or not there to wake. `POST /prepare` answers it. */
export type Ahead = "up" | "waking" | "asleep" | "not_set_up";

/** `timedOut`: no answer within the frame's timeout (not a host that closed). */
type HostOutcome = { result?: unknown; error?: CalvinApiError; timedOut?: true };

/** A session's owed drain; `start`: its runner's `start` frame is owed too, sent when no entry waits. */
interface OwedDrain {
  sessionId: string;
  start?: true;
  /** This drain, told from one owed after it while it ran (rows written before it have none). */
  token?: string;
}

/** The setting that says every row here can be told to a host at 9. */
const ALL_SAYABLE = "sessionsSayable";

/**
 * Which session a row is and where it writes: a Slack thread (`kind: "thread"`), or nowhere in Slack (`kind: "api"`).
 * Who started it does not say which: a child of a Slack thread has that origin and owner, and no thread of its own.
 */
function addressOf(row: Pick<ApiRow, "key" | "sessionId" | "originType" | "teamId" | "channelId" | "threadTs">): SessionAddress {
  const { key, sessionId, teamId } = row;
  if (!isSlackThread(row)) return { key, sessionId, kind: "api" };
  return { key, sessionId, kind: "thread", channel: row.channelId, threadTs: row.threadTs, ...(teamId ? { teamId } : {}) };
}

const drainKey = (sessionId: string) => `drain:${sessionId}`;

interface Pending {
  /** Whose request it is: an answer that names another session is not its answer. */
  sessionId: string;
  resolve: (outcome: HostOutcome) => void;
  timer: ReturnType<typeof setTimeout>;
}


export class ComputerSessionsApi {
  private readonly now: () => number;
  private readonly pending = new Map<string, Pending>();
  /** What the session's Slack threads are told (thread-feed.ts). */
  private readonly threads = new ThreadFeed({
    organizationId: () => this.deps.organizationId(),
    // A Computer is named by its machine, and bound to that name (durable-object.ts `bind`).
    machine: () => this.deps.organizationId(),
    writer: (id) => (this.deps.threadWriter ? this.deps.threadWriter(id) : threadWriterOf(this.deps.env, id)),
    row: (sessionId) => {
      const row = [...this.deps.sql.exec(`${ROW_SELECT} WHERE session_id = ?`, sessionId)][0] as unknown as ApiRow | undefined;
      if (!row) return undefined;
      const at = addressOf(row);
      return { surfaces: row.surfaces ?? null, own: at.kind === "thread" && at.channel && at.threadTs ? { channel: at.channel, ts: at.threadTs, ...(at.teamId ? { team: at.teamId } : {}) } : undefined, ...(row.botPlace ? { place: JSON.parse(row.botPlace) as Shown } : {}), writer: row.threadWriter ?? null };
    },
    bound: (thread, sessionId) => this.deps.threadWriterFor?.(thread, sessionId, this.emit) ?? Promise.resolve(null),
    // One durable counter per Computer. Rebuilding a session row must not let a clock step back
    // make the next turn look older than an open the writer has already accepted.
    dispatched: () => {
      const next = Math.max(this.now(), Number(this.deps.setting("threadDispatched") ?? 0) + 1);
      this.deps.put("threadDispatched", String(next));
      return next;
    },
    // Never replaced: a bound id is the thread's for good.
    keep: (sessionId, writer) => void this.deps.sql.exec("UPDATE sessions SET thread_writer = ? WHERE session_id = ? AND thread_writer IS NULL", writer, sessionId),
    // In a group of its own, so it holds up no drain; one slot per surface, so a later turn's replaces it. Not tried at
    // once: the call just failed.
    owe: (sessionId, writer, open: ThreadOpen) => owed.add(this.deps.store, { group: `thread-open:${sessionId}`, key: openKey(sessionId, open.surface.id), call: THREAD_OPEN, body: { writer, open }, at: this.now() + 1_000 }),
    settled: (sessionId, surfaceId) => owed.drop(this.deps.store, { key: openKey(sessionId, surfaceId) }),
    owed: (sessionId, surfaceId) => (owed.body(this.deps.store, openKey(sessionId, surfaceId)) as { open: ThreadOpen } | undefined)?.open,
    waitUntil: (promise) => this.deps.waitUntil(promise),
    now: () => this.now(),
    watch: (sessionId, until) => {
      this.feeding.set(sessionId, until);
      this.watching(sessionId);
    },
  });
  /** A session's journal batches that are out: the log's stub they went by, and the last one's answer taken. */
  private readonly chains = new Map<string, { log: SessionLogRpc; last: Promise<void>; out: number; held: number }>();
  private readonly tickets = new Map<string, number[]>();
  private gapClosedAt = 0;
  /** People (their `dir`) who typed while no host was there, and until when it is worth telling it. In memory: a hint, like `watches`. */
  private readonly preparing = new Map<string, number>();

  constructor(private readonly deps: SessionsApiDeps) {
    this.now = deps.now ?? Date.now;
    const sql = deps.sql;
    const have = new Set([...sql.exec<{ name: string }>("PRAGMA table_info(sessions)")].map((c) => c.name));
    for (const [name, type] of COLUMNS) if (!have.has(name)) sql.exec(`ALTER TABLE sessions ADD COLUMN ${name} ${type}`);
    this.requireSessionIds();
    sql.exec(`
      CREATE INDEX IF NOT EXISTS sessions_updated ON sessions (updated_at);
      CREATE UNIQUE INDEX IF NOT EXISTS sessions_session_id ON sessions (session_id);
    `);
    this.nameStorage();
    this.pinOwnerDirs();
    this.countUnsayable();
  }

  /**
   * Names the files of every row without names: those from before the columns, and any a build from before them inserts
   * after a rollback. All or none; a name already there is never touched. A failure is said and the object starts
   * without: a row with no names is refused to a host at 9 (host-bridge.ts), a host below it is told none, and the
   * next wake tries again.
   */
  private nameStorage(): void {
    const { sql } = this.deps;
    // `invalid`: a key that names no folder, left without. `shared`: rows whose folder is also another's.
    const counts = { unnamed: 0, filled: 0, invalid: 0 };
    this.fillAtWake("computer.session_storage_named", counts, () => {
      for (const { key } of [...sql.exec<{ key: string }>("SELECT runner_key AS key FROM sessions WHERE storage_dir IS NULL OR codex_name IS NULL")]) {
        counts.unnamed++;
        const names = storageNames(key);
        if (!names) counts.invalid++;
        else {
          sql.exec("UPDATE sessions SET storage_dir = COALESCE(storage_dir, ?), codex_name = COALESCE(codex_name, ?) WHERE runner_key = ?", names.dir, names.codexName, key);
          counts.filled++;
        }
      }
      if (!counts.unnamed) return undefined;
      const { rows, dirs } = [...sql.exec<{ rows: number; dirs: number }>("SELECT COUNT(storage_dir) AS rows, COUNT(DISTINCT storage_dir) AS dirs FROM sessions")][0]!;
      return { named: rows, shared: rows - dirs };
    });
  }

  /**
   * Gives every row without one its person's folder, as `nameStorage` does its names. Where a host has reported the
   * session's workspace, the folder that is in: the owner may have changed since, and the files did not move. Else the
   * owner's of today, which is where its first start puts it.
   */
  private pinOwnerDirs(): void {
    const { sql } = this.deps;
    // `reported`: from the host's path. `moved`: of those, the ones whose owner today names another folder.
    const counts = { unpinned: 0, filled: 0, reported: 0, moved: 0 };
    this.fillAtWake("computer.session_owner_dir_pinned", counts, () => {
      const rows = sql.exec<Record<string, SqlStorageValue>>(`SELECT runner_key AS key, origin_type AS originType, owner_id AS ownerId, owner_user_id AS ownerUserId,
        owner_name AS ownerName, owner_email AS ownerEmail, storage_dir AS storageDir, fork_path AS forkPath, bot FROM sessions WHERE owner_dir IS NULL`);
      for (const row of [...rows] as unknown as Array<ApiRow & { forkPath: string | null }>) {
        counts.unpinned++;
        const today = this.owner(row).dir;
        // The name is made again where naming failed just now: a path judged against none would pin today's folder for good.
        const reported = ownerDirIn(row.forkPath, row.storageDir ?? storageNames(row.key)?.dir ?? null);
        if (reported) counts.reported++;
        if (reported && reported !== today) counts.moved++;
        sql.exec("UPDATE sessions SET owner_dir = ? WHERE runner_key = ?", reported ?? today, row.key);
        counts.filled++;
      }
      return counts.unpinned ? {} : undefined;
    });
  }

  /**
   * The rows a host at 9 could not be told of (`blocked`), by reason: each wake until there are none, then no more.
   * Only this object can read them, and the count is to be zero before a host speaks 9 (design 029, W1).
   */
  private countUnsayable(): void {
    if (this.deps.setting(ALL_SAYABLE)) return;
    const counts = { rows: 0, held: 0 };
    this.fillAtWake("computer.sessions_unsayable", counts, () => {
      const reasons: Record<string, number> = {};
      const rows = this.deps.sql.exec<Record<string, SqlStorageValue>>(`SELECT runner_key AS key, session_id AS sessionId, origin_type AS originType, team_id AS teamId,
        channel_id AS channelId, thread_ts AS threadTs, storage_dir AS storageDir, codex_name AS codexName FROM sessions`);
      for (const row of rows as unknown as Iterable<ApiRow>) {
        counts.rows++;
        const reason = deliveryRefusal(addressOf(row), row);
        if (!reason) continue;
        counts.held++;
        reasons[reason] = (reasons[reason] ?? 0) + 1;
      }
      if (!counts.rows) return undefined;
      if (!counts.held) this.deps.put(ALL_SAYABLE, "1");
      return { reasons };
    });
  }

  /** Runs `fill` in one transaction and logs `counts` with what it returns; nothing when that is undefined. A failure is logged, not thrown. */
  private fillAtWake(event: string, counts: Record<string, number>, fill: () => object | undefined): void {
    const said = { event, organizationId: this.deps.setting("accountId") ?? null };
    try {
      const more = this.deps.transaction ? this.deps.transaction(fill) : fill();
      if (more) console.log(JSON.stringify({ level: "info", ...said, ...counts, ...more }));
    } catch (error) {
      console.error(JSON.stringify({ level: "error", ...said, ...counts, filled: 0, error: String(error) }));
    }
  }

  /**
   * `sessions.session_id` filled on every row and made NOT NULL, once, on a table from before it was. Only a null is
   * filled: with the key when that is a session id, else with a new id, as nothing on the row says which session it is;
   * its next `start` finds it by its key and names it. An id already there stays, also a Slack thread's that is not
   * its key's hash (ids were random until 2026-11-26): the rest of the service knows the thread by it. Counts are logged.
   */
  private requireSessionIds(): void {
    const { sql } = this.deps;
    const columns = [...sql.exec<{ name: string; type: string; notnull: number; dflt_value: string | null; pk: number }>("PRAGMA table_info(sessions)")];
    if (columns.find((c) => c.name === "session_id")?.notnull) return;
    // `conflicts`: a null row whose key is another row's id. `differ`: a Slack thread's id that is not today's hash of its key.
    const counts = { rows: 0, nulls: 0, conflicts: 0, differ: 0 };
    const rebuild = () => {
      for (const { key, id } of [...sql.exec<{ key: string; id: string | null }>("SELECT runner_key AS key, session_id AS id FROM sessions")]) {
        counts.rows++;
        if (id !== null) {
          if (parseSessionKey(key) && id !== slackSessionIdNow(key)) counts.differ++;
          continue;
        }
        counts.nulls++;
        const taken = isSessionId(key) && this.row(key) !== undefined;
        if (taken) counts.conflicts++;
        sql.exec("UPDATE sessions SET session_id = ? WHERE runner_key = ?", isSessionId(key) && !taken ? key : mintId("cs"), key);
      }
      // SQLite adds NOT NULL to a column only by a new table: the same columns, in the same order.
      const defs = columns.map((c) =>
        [c.name, c.type, c.pk ? "PRIMARY KEY" : "", c.notnull || c.name === "session_id" ? "NOT NULL" : "", c.dflt_value === null ? "" : `DEFAULT ${c.dflt_value}`].filter(Boolean).join(" "),
      );
      sql.exec(`CREATE TABLE sessions_new (${defs.join(", ")})`);
      sql.exec("INSERT INTO sessions_new SELECT * FROM sessions");
      sql.exec("DROP TABLE sessions");
      sql.exec("ALTER TABLE sessions_new RENAME TO sessions");
    };
    try {
      if (this.deps.transaction) this.deps.transaction(rebuild);
      else rebuild();
    } catch (error) {
      // Rolled back: the table is as it was, and the object does not start on it. Said, so that it is seen.
      console.error(JSON.stringify({ level: "error", event: "computer.session_ids_required", ...counts, error: String(error) }));
      throw error;
    }
    console.log(JSON.stringify({ level: "info", event: "computer.session_ids_required", ...counts }));
  }

  // ---------------------------------------------------------------- rows

  row(sessionId: string): ApiRow | undefined {
    return [...this.deps.sql.exec<Record<string, SqlStorageValue>>(`${ROW_SELECT} WHERE session_id = ?`, sessionId)][0] as unknown as ApiRow | undefined;
  }

  rowByKey(key: string): ApiRow | undefined {
    return [...this.deps.sql.exec<Record<string, SqlStorageValue>>(`${ROW_SELECT} WHERE runner_key = ?`, key)][0] as unknown as ApiRow | undefined;
  }

  private v4Host(): boolean {
    return this.deps.host() !== undefined;
  }

  private log(sessionId: string): SessionLogRpc {
    if (this.deps.log) return this.deps.log(sessionId);
    return logOf(this.deps.env, sessionId);
  }

  /** Who a session is for, by its origin and owner as they are now. Their `dir` is where a new session of theirs goes. */
  private owner(row: Pick<ApiRow, "originType" | "ownerId" | "ownerUserId" | "ownerName" | "ownerEmail"> & { bot?: string | null }): CalvinPerson {
    if (row.bot) return personForBot(row.bot, this.deps.botName?.(row.bot));
    if (row.originType === "slack" && (row.ownerId || !row.ownerUserId)) {
      const person = this.deps.slackPerson(row.ownerId ?? "");
      return row.ownerUserId ? { ...person, userId: row.ownerUserId } : person;
    }
    // Work 183: a Slack thread whose member has no Slack user we know is theirs too, not everyone's `slack-`.
    return personForMember(row.ownerUserId ?? "", { ...(row.ownerName ? { name: row.ownerName } : {}), ...(row.ownerEmail ? { email: row.ownerEmail } : {}) });
  }

  /** The runner's spec for a session. The owner is today's; the folder is the row's, where the workspace is. */
  private spec(row: ApiRow): CalvinSessionSpec {
    const common = {
      ...addressOf(row),
      title: row.title,
      mode: row.mode ?? DEFAULT_MODE,
      ...(row.model ? { model: row.model } : {}),
      ...(row.effort ? { effort: row.effort } : {}),
      ...(isSpeed(row.speed) ? { speed: row.speed } : {}),
      metadata: parseMetadata(row.metadata),
      ...(row.role ? { role: JSON.parse(row.role) as CalvinRoleSpec } : {}),
      ...(row.sdkSessionId ? { sdkSessionId: row.sdkSessionId } : {}),
    };
    const person = this.owner(row);
    // A bot's folder is its id's and no other, also for a thread that ran as a person's until the bot answered in it.
    const owner = { ...person, dir: row.bot ? person.dir : row.ownerDir ?? person.dir };
    const origin = common.kind === "thread" ? { type: "slack" } : { type: row.originType, ...(row.originClient ? { client: row.originClient } : {}) };
    const machine = this.machineNumber(row.sessionId);
    return { ...common, origin, owner, ...(machine ? { machine } : {}) };
  }

  /** The number of the machine the session's runner is on (work 224), which its `runtime.connected` records; undefined with one machine. */
  private machineNumber(sessionId: string): number | undefined {
    const machines = this.deps.machines?.();
    if (!machines) return undefined;
    const at = [...this.deps.sql.exec<{ m: string | null }>("SELECT host_machine AS m FROM sessions WHERE session_id = ?", sessionId)][0]?.m ?? null;
    return machines.find((m) => m.id === at)?.n;
  }

  // ---------------------------------------------------------------- operations

  async handle(caller: ApiRequest, op: ApiOp): Promise<ApiReply> {
    // The wire authorizes by a key's record (scopes, member), not by SessionLog's `access`, so an
    // agent's key, bound to its session (spec 34.3), gets no record: it cannot be used on the wire.
    if (caller.apiKey && caller.principal.kind !== "agent") this.deps.keys.observe(caller.apiKey, caller.principal.subject);
    switch (op.op) {
      case "me":
        return this.me(caller);
      case "prepare":
        return this.prepare(caller);
      case "ticket":
        return this.ticket(caller, op.body);
    }
  }

  private async me(caller: ApiRequest): Promise<ApiReply> {
    const key = caller.apiKey;
    // A person's own, so only their own credential is told: never an agent's or a project's.
    const personal = caller.principal.kind !== "agent" && key?.kind !== "project";
    return {
      status: 200,
      body: {
        person: { id: caller.principal.subject, name: caller.name ?? "", email: caller.email },
        organization: { id: this.deps.organizationId(), name: null },
        credential: key
          ? { id: key.id, name: key.name, kind: "key", scopes: caller.principal.scopes, expiresAt: key.expiresAt, createdAt: key.createdAt }
          : { id: null, name: null, kind: "login", scopes: caller.principal.scopes, expiresAt: null, createdAt: null },
        computer: { status: this.deps.computerStatus(), region: null, wireUrl: this.deps.env.WIRE_PUBLIC_URL || null },
        defaults: { model: MODELS[0]!.id, effort: null, mode: DEFAULT_MODE, speed: null },
        capabilities: capabilities(attachmentsOf(this.deps.env) !== null),
        subscription: (personal && (await this.deps.subscriptionOf?.(caller.principal.subject))) || null,
      },
    };
  }

  /**
   * Someone types a new thread's first message (work 184): a running host fetches their clones now; a parked machine
   * is woken as the send would wake it, behind the same credit gate, and its host is told at `hello`. A computer that
   * was never set up is left to the send. Always 202, with the machine as it was found (null: the caller is no person).
   */
  private async prepare(caller: ApiRequest): Promise<ApiReply> {
    const { kind, subject } = caller.principal;
    // A thread's owner is a member; an agent or a project key has no clones of its own.
    const computer = kind === "agent" || !subject.startsWith("usr_") ? null : await this.deps.wakeAhead();
    const result = computer ? this.askForClones(personForMember(subject).dir, computer) : "not_member";
    this.deps.telemetry?.prepareAsked(subject, result);
    return { status: 202, body: { computer } };
  }

  /** Have the host refresh `person`'s clones, now or at its hello. */
  private askForClones(person: string, computer: Ahead): Prepared {
    if (this.deps.host() && this.deps.send({ t: "refresh-clones", person })) return "asked";
    if (computer === "asleep" || computer === "not_set_up") return computer;
    this.preparing.set(person, this.now() + PREPARE_WAITS_MS);
    return computer === "waking" ? "waking" : "starting";
  }

  private async ticket(caller: ApiRequest, body: unknown): Promise<ApiReply> {
    const began = performance.now();
    const facts: { sessions?: number; keyWritten?: boolean } = {};
    const reply = await this.mint(caller, body, facts);
    const t = this.deps.telemetry;
    if (t) {
      const reason = reply.error ? (reply.error as { reason?: unknown }).reason : undefined;
      const result = !reply.error
        ? "minted"
        : typeof reason === "string"
          ? reason
          : reply.error.code === "unavailable"
            ? "not_configured"
            : reply.error.code === "invalid_request"
              ? "invalid"
              : reply.error.code;
      t.ticket({ surface: caller.principal.via === "opc" ? "cli" : "api", ms: performance.now() - began, result, ...facts });
    }
    return reply;
  }

  private async mint(caller: ApiRequest, body: unknown, facts: { sessions?: number; keyWritten?: boolean }): Promise<ApiReply> {
    const key = caller.apiKey;
    if (!key) return { status: 403, error: { code: "forbidden", message: "Tickets are minted for API keys.", reason: "api_key_required" } };
    if (key.kind === "project") return { status: 403, error: { code: "forbidden", message: "Project keys cannot mint tickets.", reason: "project_key" } };
    if (caller.principal.kind === "agent") return { status: 403, error: { code: "forbidden", message: "A session's key cannot mint tickets.", reason: "agent_key" } };
    if (!this.deps.env.WIRE_TICKET_KEY) return { status: 503, error: { code: "unavailable", message: "Tickets are not available yet.", retryAfterMs: 60_000 } };
    const request = validateTicketRequest(body, caller.userAgent);
    if (!request.ok) return invalid(request.errors[0]!.field, request.errors[0]!.message);
    const now = this.now();
    const recent = (this.tickets.get(key.id) ?? []).filter((at) => now - at < 60_000);
    if (recent.length >= TICKETS_PER_MINUTE) {
      return { status: 429, error: { code: "rate_limited", message: "At most 60 tickets a minute per key.", retryAfterMs: 60_000 - (now - recent[0]!) } };
    }
    recent.push(now);
    this.tickets.set(key.id, recent);
    const tunnelId = this.deps.tunnelId();
    if (!tunnelId) return this.unavailable();
    facts.keyWritten = await this.deps.keys.ensure(key, caller.principal.subject);
    facts.sessions = request.value.sessionIds?.length ?? 0;
    try {
      const org = this.deps.organizationId();
      const ticket = await mintTicket(this.deps.env, { ...request.value, org, member: caller.principal.subject, computer: org, tunnelId, keyId: key.id }, now);
      return { status: 200, body: { ticket } };
    } catch (error) {
      if (error instanceof TicketTooLongError) return invalid("sessionIds", "Too many sessionIds for one ticket.");
      throw error;
    }
  }

  // ---------------------------------------------------------------- tracks and threads (spec 36.3)

  /** Watch leases (spec 40.5), in memory only: session → until (ms). */
  private readonly watches = new Map<string, number>();
  /** The thread feed's lease on a session's live text (thread-feed.ts), beside the browsers': in memory, as theirs. */
  private readonly feeding = new Map<string, number>();
  /**
   * Sessions whose live text Live said no socket reads: once the browser lease ends, skipped until a new `watch` (at each
   * subscribe and renewal). In memory and with no timer: an object that woke knows of none, publishes, and is told
   * again. Not read from `watches`, which an eviction empties while the browser still reads.
   */
  private readonly unread = new Set<string>();
  /** Counts `watch` calls: a "nobody reads" that left Live before a watch may arrive after it, and is not believed. */
  private watched = 0;

  /**
   * Writes only the runner's row (spec 35.4) and answers; the session's drain is owed with its start: the
   * `start` frame goes when nothing waits, at once if the host is up, else at `hello`.
   */
  async start(spec: StartSpec): Promise<void> {
    const s = spec.session;
    if (spec.bot === undefined) throw new Error(`the start of ${s.id} does not say whom it runs as`);
    const slack = s.origin.slack;
    const key = slack?.teamId && slack.threadTs ? sessionKey(slack.teamId, slack.channelId, slack.threadTs) : s.id;
    const member = isMemberId(s.owner.id) ? s.owner.id : null;
    const slackUser = s.owner.id.startsWith("slack:") ? s.owner.id.slice(s.owner.id.lastIndexOf(":") + 1) : member && slack ? ((await this.deps.slackOfMember?.(member)) ?? null) : null;
    const now = this.now();
    const role = spec.role ? JSON.stringify(spec.role) : null;
    const metadata = Object.keys(s.metadata ?? {}).length ? JSON.stringify(s.metadata) : null;
    const set = [s.title, spec.settings.mode, spec.settings.model, spec.settings.effort, spec.settings.speed, metadata, role, spec.scheduledBy ?? null, spec.bot?.id ?? null, spec.place ? JSON.stringify(spec.place) : null];
    if (this.row(s.id)) {
      this.deps.sql.exec("UPDATE sessions SET title = ?, mode = ?, model = ?, effort = ?, speed = ?, metadata = ?, role = ?, scheduled_by = ?, bot = ?, bot_place = ? WHERE session_id = ?", ...set, s.id);
    } else if (this.rowByKey(key)) {
      // A Slack thread this Computer already ran: the same row, now named by its session.
      // A writer belongs to the previous session alone. The new one must claim its own.
      this.deps.sql.exec(
        "UPDATE sessions SET title = ?, mode = ?, model = ?, effort = ?, speed = ?, metadata = ?, role = ?, scheduled_by = ?, bot = ?, bot_place = ?, session_id = ?, thread_writer = NULL, owner_user_id = COALESCE(?, owner_user_id) WHERE runner_key = ?",
        ...set, s.id, member, key,
      );
    } else {
      const names = storageNames(key);
      const { dir } = this.owner({ originType: s.origin.type, ownerId: slackUser, ownerUserId: member, ownerName: s.owner.name, ownerEmail: s.owner.email, bot: spec.bot?.id });
      this.deps.sql.exec(
        `INSERT INTO sessions (runner_key, team_id, channel_id, thread_ts, owner_id, title, mode, model, effort, speed, metadata, role, scheduled_by, bot, bot_place,
           created_at, updated_at, session_id, origin_type, origin_client, owner_user_id, owner_name, owner_email, storage_dir, codex_name, owner_dir)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        key, slack?.teamId ?? "", slack?.channelId ?? "", slack?.threadTs ?? "", slackUser,
        ...set, now, now, s.id, s.origin.type, s.origin.client, member, s.owner.name || null, s.owner.email, names?.dir ?? null, names?.codexName ?? null, dir,
      );
    }
    if (s.surfaces) this.setSurfaces(s.id, s.surfaces);
    const row = this.row(s.id)!;
    this.deps.chooseHarness?.(row, spec.harness === "claude" || spec.harness === "codex" ? spec.harness : undefined);
    // Made to be written to, perhaps never: the first entry's drain brings its runner up, as it does one that was stopped.
    // An entry may be waiting all the same: its drain can come before this row, and is dropped then (`drainNow`). So
    // the inbox is read once, with no start owed: nothing waiting, nothing sent.
    this.owe(s.id, spec.idle ? {} : { start: true });
    this.deps.waitUntil(this.runOwed(s.id).catch((error: unknown) => console.warn(JSON.stringify({ level: "warn", event: "computer.start_failed", sessionId: s.id, message: String(error) }))));
  }

  /** The runner is suspended (the host's `sessions.suspend`); the row stays. Nothing when the host is down: no runner runs. */
  async stop(sessionId: string): Promise<void> {
    const row = this.row(sessionId);
    // A start still owed is not sent: the drain stays owed for the entries that wait, if any.
    if (owed.has(this.deps.store, drainKey(sessionId))) this.owe(sessionId);
    this.watches.delete(sessionId);
    this.feeding.delete(sessionId);
    this.threads.stopped(sessionId);
    if (!row || !this.v4Host()) return;
    await this.ask({
      t: "api", id: crypto.randomUUID(), sessionId, method: "sessions.suspend", params: { sessionId },
      actor: { id: "platform", name: null, via: "system", client: null },
      member: "platform",
    });
  }

  /**
   * A thread's writer says what Slack would not show (contract.ts `record`): the host's writer appends it. Sent to a
   * host that is there and never wakes one; the host's code is the answer, unchanged, for the caller to try again by.
   */
  async record(lost: { idempotencyKey: string; params: { sessionId: string; type: "delivery.failed"; data: Record<string, unknown> } }): Promise<string | undefined> {
    const { sessionId } = lost.params;
    const outcome = await this.ask({
      t: "api", id: crypto.randomUUID(), sessionId, method: "host.record", params: lost.params,
      actor: { id: "platform", name: null, via: "system", client: null },
      member: "platform",
      idempotencyKey: lost.idempotencyKey,
    });
    return outcome.error?.code;
  }

  /**
   * Spec 36.3, called only by the session's SessionLog (its owed `drain`): the session's drain is owed here,
   * on the shared outbox, and run. Resolves when the waiting entries were delivered, or wait for the host.
   */
  async drain(sessionId: string): Promise<void> {
    this.owe(sessionId);
    await this.runOwed(sessionId);
  }

  /**
   * What this object holds in memory for the host now, for `computer.owed_alarm` (diagnosis of the 2026-12-31 restart
   * loop): host calls waiting on an answer, and journal batches out to the SessionLog or held behind them.
   */
  inFlight(): { pending_calls: number; journal_chains: number; journal_out: number; journal_held: number } {
    let out = 0;
    let held = 0;
    for (const chain of this.chains.values()) {
      out += chain.out;
      held += chain.held;
    }
    return { pending_calls: this.pending.size, journal_chains: this.chains.size, journal_out: out, journal_held: held };
  }

  /** The calls owed here: one group's (a session's drain, or the Computer's own `group`), or all that are due (the alarm). */
  runOwed(group?: string): Promise<void> {
    return owed.run(this.deps.store, this.sendOwed, Date.now(), this.emit, group);
  }

  private readonly emit = emitter("computer", () => ({ org: this.deps.organizationId() }), {
    env: () => this.deps.env,
    waitUntil: (promise) => this.deps.waitUntil(promise),
    fetch: () => this.deps.telemetryFetch,
  });

  private readonly sendOwed = async (call: string, body: unknown): Promise<void> => {
    if (call === THREAD_OPEN) {
      const { writer, open } = body as { writer: string | null; open: ThreadOpen };
      return this.threads.again(open.session, writer, open);
    }
    if (call !== "drain") return this.deps.sendOwed(call, body);
    const { sessionId, start, token } = body as OwedDrain;
    await this.drainNow(sessionId, start === true, token);
  };

  /** One owed drain per session (its group, its key): a later one replaces it, so it reads the inbox again. */
  private owe(sessionId: string, opts: { start?: boolean; at?: number } = {}): void {
    const body: OwedDrain = { sessionId, ...(opts.start ? { start: true } : {}), token: crypto.randomUUID() };
    owed.add(this.deps.store, { group: sessionId, key: drainKey(sessionId), call: "drain", body, ...(opts.at ? { at: opts.at } : {}) });
  }

  /**
   * The session's waiting inbox entries, in order, each as one `api` frame (the first starts the runner),
   * each then reported to its SessionLog; with none, the `start` frame if one is owed.
   */
  private async drainNow(sessionId: string, start: boolean, token?: string): Promise<void> {
    // No runner row, no drain.
    if (!this.row(sessionId)) return;
    const log = this.log(sessionId);
    let inbox = await this.admit(sessionId, await log.inbox());
    if (!this.v4Host()) {
      // Billing is asked before the host is looked at again: a host that says hello meanwhile is drained now.
      const refused = inbox.entries.length > 0 && (await this.planRefused());
      if (!this.v4Host()) return this.awaitHost(sessionId, start, inbox.entries, token, refused);
    }
    if (inbox.entries.length === 0) return start ? this.sendStart(sessionId, inbox, token) : undefined;
    const moving = this.epochSends.get(sessionId);
    if (moving) {
      // The host hears the new epoch first; the frames then carry the log as it is after.
      await moving;
      inbox = await this.admit(sessionId, await log.inbox());
    }
    for (const entry of inbox.entries) {
      const row = this.row(sessionId);
      if (!row) return;
      const outcome = await this.deliver(row, entry, inbox);
      if (outcome === "lost") {
        // No answer: the entry waits and the drain is tried again; the host's idempotency (the entry's id) covers a frame that did land.
        this.wakeHost();
        throw new Error("the host did not answer");
      }
      await log.delivered(entry.id, outcome);
    }
  }

  /**
   * The credit gate, before anything wakes the machine: when entries that spend wait and billing refuses
   * the organization, each is reported `insufficient_credits` here, and the inbox goes on with the rest.
   * Billing unavailable throws: the entries wait and the owed drain is tried again, waking nothing.
   */
  private async admit(sessionId: string, inbox: Inbox): Promise<Inbox> {
    const spending = inbox.entries.filter((entry) => SPENDS.has(entry.kind));
    const row = this.row(sessionId);
    if (spending.length === 0 || !row) return inbox;
    const refusal = await this.deps.planRefusal?.(row.bot !== null);
    const admitted = refusal ? undefined : await this.deps.admitted(row);
    if (admitted === true) return inbox;
    const log = this.log(sessionId);
    if (row.bot !== null) logBotTurnRefused(this.deps.organizationId(), "admission");
    const outcome = refusal
      ? { ok: false as const, code: "model_refused", message: refusal }
      : { ok: false as const, code: "insufficient_credits", message: admitted?.refused ?? "Your organization is out of credits." };
    for (const entry of spending) await log.delivered(entry.id, outcome);
    return { ...inbox, entries: inbox.entries.filter((entry) => !SPENDS.has(entry.kind)) };
  }

  /** The `start` frame: the runner up before its first entry. A refused route starts nothing: the first turn reports it. */
  private async sendStart(sessionId: string, inbox: Inbox, token?: string): Promise<void> {
    // The same Slack row can have been adopted by a new session while inbox was pending.
    this.place(sessionId);
    const row = this.row(sessionId);
    if (!row) return;
    const routed = await this.deps.routeSession?.(this.spec(row), row.ownerUserId ?? undefined);
    if (routed?.error) return;
    const as = this.runsAs(row);
    this.requireSayable(routed?.session ?? this.spec(row), as.bot);
    const id = crypto.randomUUID();
    const sent = await this.withSecrets(row, (secrets) => {
      // Routing and secrets can also yield. Only the current session may start this folder.
      if (row.originType === "slack" && !this.hasRow(sessionId)) return undefined;
      this.startSent(row);
      return this.deps.send({
        t: "start", id, session: routed?.session ?? this.spec(row), ...as, epoch: inbox.epoch, lastSeq: inbox.lastSeq,
        ...secrets, role: row.role ? (JSON.parse(row.role) as CalvinRoleSpec) : null,
      });
    });
    if (sent === undefined) return;
    if (!sent) return this.awaitHost(sessionId, true, [], token);
    this.pending.set(id, { sessionId, resolve: () => undefined, timer: setTimeout(() => this.settle(id, {}), HOST_CALL_TIMEOUT_MS) });
  }

  /**
   * No host: the drain stays owed until `hello` makes it due (`helloOwed`), HOST_AWAITED_MS at the latest.
   * Entries that wait wake the machine, each reported `dispatch.parked` (the no-host alert); a start alone does not,
   * nor entries of an organization whose machine will not wake (`planRefusal`), which wait PLAN_AWAITED_MS.
   */
  private awaitHost(sessionId: string, start: boolean, entries: InboxEntry[], token?: string, refused = false): void {
    // A drain owed while this one ran replaces it and runs next, reading the inbox again: it waits and reports, not this one.
    const current = owed.body(this.deps.store, drainKey(sessionId)) as OwedDrain | undefined;
    if (current && current.token !== token) return;
    this.owe(sessionId, { start, at: Date.now() + (refused ? PLAN_AWAITED_MS : HOST_AWAITED_MS) });
    if (entries.length === 0 || refused) return;
    const row = this.row(sessionId);
    for (const entry of entries) this.emit("dispatch.parked", { ...dispatchOf(entry), session_key: sessionId, ...(row ? { surface: surfaceOfSession(row) } : {}), method: DRAIN_METHODS[entry.kind] });
    this.wakeHost();
  }

  /**
   * The machine will not wake for this organization (2026-12-01, a trial with no plan connected): its waiting entries
   * wait for the computer a connected plan brings, unreported and waking nothing. Billing that cannot answer is no refusal.
   */
  private async planRefused(): Promise<boolean> {
    return (await this.deps.planRefusal?.(false).catch(() => undefined)) !== undefined;
  }

  /** What a frame with a spec says beside it (host-protocol/frames.ts `bot`): the bot, with the repositories it has now. Nothing: a person's. */
  private runsAs(row: ApiRow): { bot?: PublishedBot } {
    return row.bot === null ? {} : { bot: this.deps.publishedBot(row.bot) };
  }

  /** `send` in the step the session's secrets are as they are now (secrets-store.ts `inOrder`), given what the frame says of them. */
  private async withSecrets<T>(row: ApiRow, send: (secrets: { secrets?: SessionSecret[]; secretsRev?: number }) => T): Promise<T> {
    const { secretsFor, secretsRev } = this.deps;
    if (!secretsFor) return send({});
    return secretsRev ? inOrder(() => secretsFor(row), secretsRev, send) : send({ secrets: await secretsFor(row) });
  }

  /**
   * Which machine the session's runner is on (work 224, machine/spread.ts), as `host_machine`: a runner that is up, or
   * whose start was sent within START_LASTS_MS, stays; otherwise the least-loaded awake machine, steady ones first.
   * Nothing awake: left as it is, for the first machine's wake.
   */
  place(sessionId: string): void {
    const machines = this.deps.machines?.();
    if (!machines) return;
    const row = [...this.deps.sql.exec<{ machine: string | null; status: string | null; at: number | null }>(
      "SELECT host_machine AS machine, status, start_sent_at AS at FROM sessions WHERE session_id = ?", sessionId,
    )][0];
    if (!row) return;
    const up = row.status === "starting" || row.status === "idle" || row.status === "busy" || (row.at !== null && row.at > this.now() - START_LASTS_MS && !isGone(row.status));
    const { machine, wake } = spread(machines, up ? row.machine : undefined);
    if (wake) this.deps.wantMachine?.(wake);
    if (machine === undefined || machine === row.machine) return;
    this.deps.sql.exec("UPDATE sessions SET host_machine = ? WHERE session_id = ?", machine, sessionId);
    console.log(JSON.stringify({ level: "info", event: "computer.session_placed", org: this.deps.organizationId(), sessionId, machine: machine ?? "main", from: row.machine ?? "main" }));
  }

  /** Before a frame with a spec: what the host asks for the session from here on may be for its start (`ended`), and a change of its secrets is for it too. */
  private startSent(row: ApiRow): void {
    this.deps.sql.exec("UPDATE sessions SET start_sent_at = ? WHERE session_id = ?", this.now(), row.sessionId);
  }

  /**
   * Whether a published bot's session has ended: its runner is gone and none is being started. The row alone does not
   * say so: it stays `stopped` or `error` until the next runner reports itself, which is after that one's clones were asked for.
   */
  ended(key: string): boolean {
    const row = [...this.deps.sql.exec<{ status: string | null; at: number | null }>("SELECT status, start_sent_at AS at FROM sessions WHERE runner_key = ?", key)][0];
    return isGone(row?.status) && (row!.at === null || row!.at < this.now() - START_LASTS_MS);
  }

  /** Throws for a session the host cannot be told of: what waits stays in the inbox and its drain is tried again, and the machine is not woken for it. */
  private requireSayable(spec: CalvinSessionSpec, bot: PublishedBot | undefined, entry?: InboxEntry): void {
    const reason = this.deps.blocked?.(spec, bot);
    if (!reason) return;
    console.error(JSON.stringify({ level: "error", event: "computer.delivery_blocked", sessionId: spec.sessionId, reason }));
    if (entry) {
      this.emit("dispatch.blocked", { ...dispatchOf(entry), session_key: spec.sessionId, surface: surfaceOfSpec(spec), method: DRAIN_METHODS[entry.kind], reason }, "warn");
      if (spec.sessionId) this.deps.tellHeld?.(spec.sessionId);
    }
    throw new Error(`the session cannot be delivered: ${reason}`);
  }

  private wakeHost(): void {
    this.deps.waitUntil(this.deps.wake().catch((error: unknown) => console.warn(JSON.stringify({ level: "warn", event: "computer.api_wake_failed", message: String(error) }))));
  }

  /** One entry to the host: the model route first (a turn's; admitted already, `admit`), then the `api` frame. */
  private async deliver(row: ApiRow, entry: InboxEntry, inbox: Inbox): Promise<DeliveredOutcome | "lost"> {
    // Before the route: its frames (the model's, the secrets') go to the machine the runner will be on.
    this.place(row.sessionId);
    let session = this.spec(row);
    this.requireSayable(session, this.runsAs(row).bot, entry);
    // Asked for beside the route, so a message with files waits for the longer of them, and one without for nothing.
    // None for a published bot: a pass reads with the organization's Slack app.
    const passes = row.bot === null ? this.filePasses(row.sessionId, entry) : undefined;
    let model: RoutedApiSession["model"];
    let platform: true | undefined;
    if (SPENDS.has(entry.kind)) {
      if (this.deps.routeSession) {
        const routed = await this.deps.routeSession(session, entry.actor.subject, slackPoster(entry));
        if (routed.refused && row.bot !== null && routed.error?.code === "model_unavailable") logBotTurnRefused(this.deps.organizationId(), "route");
        if (routed.refused) return { ok: false, code: "model_refused", message: routed.error?.message ?? "The model is not available." };
        if (routed.error?.code === "computer_unavailable") return "lost";
        if (routed.error) {
          const { retryable: _retryable, requestId: _requestId, ...error } = routed.error;
          return { ok: false, ...error };
        }
        session = routed.session;
        model = routed.model;
        platform = routed.platform;
      }
    }
    // A turn's attachments (work 126) ride beside `params`, not in them: the runner reads the frame's own
    // `attachments` and takes an unknown field in `params` as `invalid_request`.
    // Nor what a turn answers in Slack (`asked`), which is the thread's writer's to know and no runner's.
    const { attachments, asked, ...body } = entry.body && typeof entry.body === "object" ? (entry.body as Record<string, unknown>) : {};
    const method = DRAIN_METHODS[entry.kind];
    const surfaces = row.surfaces ? (JSON.parse(row.surfaces) as CalvinApiSurface[]) : undefined;
    const dims = { ...dispatchOf(entry), session_key: row.sessionId, surface: surfaceOfSession(row), method };
    // The session's threads hear of the turn before the host does: their fold is there for its first text. Not waited for.
    const turnId = entry.kind === "turn" && isId("tn", entry.id) ? entry.id : undefined;
    const place = row.botPlace ? { place: JSON.parse(row.botPlace) as Shown, ...(asked ? { asked: asked as Asked } : {}) } : undefined;
    this.threads.open(row.sessionId, session, surfaces, inbox, row.threadWriter ?? null, turnId, place);
    let sentAt: number | undefined;
    const sent = () => {
      sentAt = Date.now();
      // `session_kind`: where the session is rendered, thread (Slack) or api, the field that sets the host's delivery mode (host-bridge.ts).
      // `via`: where this message came from; a Slack reply can reach a session started elsewhere that was bound to its thread.
      this.emit("dispatch.sent", { ...dims, wait_ms: Math.max(0, sentAt - entry.at), session_kind: session.kind, via: apiVia(entry.actor.via) });
    };
    const filePasses = passes && (await passes);
    const outcome = await this.withSecrets(row, (secrets) => {
      this.startSent(row);
      return this.ask({
        t: "api",
        id: crypto.randomUUID(),
        sessionId: row.sessionId,
        method: DRAIN_METHODS[entry.kind],
        // One turn id end to end (spec 40.2): the entry's id is the turn's in the log. An id the host would not take is left to it.
        params: { ...body, sessionId: row.sessionId, ...(turnId ? { turnId } : {}) },
        ...(Array.isArray(attachments) && attachments.length ? { attachments: attachments as CalvinApiAttachment[] } : {}),
        actor: { id: entry.actor.subject, name: null, via: apiVia(entry.actor.via), client: null },
        member: entry.actor.subject,
        idempotencyKey: entry.id,
        ...(entry.trace ? { requestId: entry.trace } : {}),
        session,
        ...this.runsAs(row),
        epoch: inbox.epoch,
        lastSeq: inbox.lastSeq,
        ...secrets,
        ...(model ? { model } : {}),
        // Design 022 3.1: the surface the message came from (none: not on the frame, which the runner reads as null), and the set.
        ...(entry.surfaceId ? { surfaceId: entry.surfaceId } : {}),
        ...(surfaces ? { surfaces } : {}),
        ...(filePasses ? { filePasses } : {}),
      }, sent);
    });
    if (sentAt !== undefined) {
      const duration_ms = Date.now() - sentAt;
      if (outcome.timedOut) this.emit("dispatch.replied", { ...dims, duration_ms, outcome: "timed_out", error_type: "timeout" }, "warn");
      else if (outcome.error) this.emit("dispatch.replied", { ...dims, duration_ms, outcome: "failed", code: outcome.error.code });
      else this.emit("dispatch.replied", { ...dims, duration_ms, outcome: "completed" });
    }
    if (!outcome.error) return { ok: true, result: outcome.result, ...(platform ? { platform } : {}) };
    if (outcome.error.code === "computer_unavailable") return "lost";
    // The host's error whole: its status (409 `turn_not_cancellable`, …) and fields are the response's.
    const { retryable: _retryable, requestId: _requestId, ...error } = outcome.error;
    return { ok: false, ...error };
  }

  /** The passes to a Slack turn's files; undefined when it has none. Never throws: a file with no pass stays a link to Slack, and the message goes. */
  private filePasses(sessionId: string, entry: InboxEntry): Promise<Record<string, string> | undefined> | undefined {
    const turn = entry.actor.via === "slack" ? slackTurnOf(entry.body) : undefined;
    const files = turn ? filesOf(turn) : [];
    if (!files.length) return undefined;
    return this.deps.filePasses?.(sessionId, files).catch((error: unknown) => {
      console.warn(JSON.stringify({ level: "warn", event: "computer.file_passes_failed", sessionId, message: String(error) }));
      return undefined;
    });
  }

  /** A frame the host answers by `id`; `computer_unavailable` when it is gone or silent. */
  private ask(frame: Extract<CalvinGatewayToHost, { t: "api" }>, sent?: () => void): Promise<HostOutcome> {
    if (!this.deps.send(frame)) return Promise.resolve({ error: hostLost() });
    sent?.();
    return new Promise<HostOutcome>((resolve) =>
      this.pending.set(frame.id, { sessionId: frame.sessionId, resolve, timer: setTimeout(() => this.settle(frame.id, { error: hostLost(), timedOut: true }), HOST_CALL_HELD_TIMEOUT_MS) }),
    );
  }

  /** Whether a session's drain waits for the machine: a wake that fails then owes `wakeFailed`. */
  owes(): boolean {
    return this.drainsOwed().length > 0;
  }

  /** The sessions whose drain is owed (the outbox also holds the Computer's other calls). */
  private drainsOwed(): string[] {
    return owed.groups(this.deps.store).filter((group) => owed.has(this.deps.store, drainKey(group)));
  }

  /** A wake that failed for good: each waiting entry of each waiting session is reported `computer_unavailable`. */
  async wakeFailed(): Promise<void> {
    for (const sessionId of this.drainsOwed()) {
      const log = this.log(sessionId);
      for (const entry of (await log.inbox()).entries) {
        await log.delivered(entry.id, { ok: false, code: "computer_unavailable", message: "The computer could not start." });
      }
      owed.drop(this.deps.store, { group: sessionId });
    }
  }

  /** At `hello`: who typed meanwhile, before the drains so a start finds its refresh running; the drains that waited for the host; the watch leases still live. */
  private helloOwed(): void {
    for (const [person, until] of this.preparing) if (until > this.now()) this.deps.send({ t: "refresh-clones", person });
    this.preparing.clear();
    owed.due(this.deps.store);
    this.deps.waitUntil(this.runOwed().catch((error: unknown) => console.warn(JSON.stringify({ level: "warn", event: "computer.drain_failed", message: String(error) }))));
    const now = this.now();
    for (const leases of [this.watches, this.feeding]) for (const [sessionId, until] of leases) if (until <= now) leases.delete(sessionId);
    for (const sessionId of new Set([...this.watches.keys(), ...this.feeding.keys()])) this.watching(sessionId);
  }

  /** The host is told the later of the two leases, a browser's and the thread feed's: neither shortens the other's. */
  private watching(sessionId: string): void {
    const until = Math.max(this.watches.get(sessionId) ?? 0, this.feeding.get(sessionId) ?? 0);
    if (until > this.now() && this.v4Host()) this.deps.send({ t: "watch", sessionId, until });
  }

  /** Spec 40.5: relayed while the lease is later than now; never wakes a machine, never counted by parking. */
  watch(sessionId: string, until: number): void {
    if (!this.hasRow(sessionId)) return;
    this.watched++;
    this.unread.delete(sessionId);
    // Two readers and their renewals can arrive out of order. A late lease must
    // neither shorten the host's watch nor remove the one replayed on redial.
    if (until <= this.now() || until <= (this.watches.get(sessionId) ?? 0)) return;
    this.watches.set(sessionId, until);
    this.watching(sessionId);
  }

  /** "Send this block so far." */
  block(sessionId: string, blockId: string): void {
    if (this.hasRow(sessionId) && this.v4Host()) this.deps.send({ t: "block", sessionId, blockId });
  }

  /**
   * Org's access for a session, as the host's `access` frame (kept by the host in memory; read again from Org at `hello`):
   * `members` null for the `org` audience, else the people it is shared with (the owner is implicit). They have its
   * files and its terminal, which beneath a published bot are its owner's alone: none are named there (design 031 2).
   */
  setAccess(sessionId: string, access: Access, admins: string[]): void {
    if (!this.v4Host()) return;
    const people = access.published || access.writers === "members" ? [] : access.writers.filter((by) => by.startsWith("user:") && by !== `user:${access.owner}`).map((by) => by.slice(5));
    const members = access.audience === "org" ? null : people;
    this.deps.send({ t: "access", access: { sessionId, owner: access.owner, members, ...(admins.length ? { admins } : {}) } });
  }

  /**
   * Org's set of a session's surfaces (design 022 3.1): kept on its row, sent with its next `api` frame; no frame of its own.
   * A row is never removed (X20), so a set shorter than the one kept is a late read (`forHost` after a push) and is ignored.
   */
  setSurfaces(sessionId: string, surfaces: SessionSurface[]): void {
    const kept = this.deps.sql.exec<{ surfaces: string | null }>("SELECT surfaces FROM sessions WHERE session_id = ?", sessionId).toArray()[0]?.surfaces;
    if (kept && (JSON.parse(kept) as SessionSurface[]).length > surfaces.length) return;
    this.deps.sql.exec("UPDATE sessions SET surfaces = ? WHERE session_id = ?", JSON.stringify(surfaces), sessionId);
  }

  // ---------------------------------------------------------------- the host

  private unavailable(): ApiReply {
    this.deps.telemetry?.unavailable();
    this.deps.waitUntil(
      this.deps.wake().catch((error: unknown) => console.warn(JSON.stringify({ level: "warn", event: "computer.api_wake_failed", message: String(error) }))),
    );
    return { status: 503, error: { code: "computer_unavailable", message: "Your computer is starting. Retry.", retryAfterMs: RETRY_COMPUTER_MS } };
  }

  private settle(id: string, outcome: HostOutcome): void {
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    pending.resolve(outcome);
  }

  /** A session frame from the host; false when it is not one. */
  async onHostFrame(frame: CalvinHostToGatewayV4): Promise<boolean> {
    switch (frame.t) {
      case "api-result":
        this.settle(frame.id, frame.error ? { error: frame.error } : { result: frame.result });
        return true;
      case "started":
        if (frame.sessionId !== undefined && this.pending.get(frame.id) && this.pending.get(frame.id)!.sessionId !== frame.sessionId) {
          console.error(JSON.stringify({ level: "error", event: "computer.started_mismatch", sessionId: this.pending.get(frame.id)!.sessionId, said: frame.sessionId }));
          return true;
        }
        this.settle(frame.id, frame.error ? { error: frame.error } : { result: { status: frame.status } });
        return true;
      case "journal":
        await this.journal(frame.sessionId, frame.epoch, frame.events);
        return true;
      case "wake":
        // The host has no spec of the session: owed a start, as one sent while it was away.
        if (this.hasRow(frame.sessionId)) {
          this.owe(frame.sessionId, { start: true });
          this.deps.waitUntil(this.runOwed(frame.sessionId).catch(() => undefined));
        }
        return true;
      case "delta": {
        // Never acknowledged, never stored; dropped for a session with no runner row here (spec 36.3).
        if (Array.isArray(frame.deltas) && this.hasRow(frame.sessionId)) {
          const { sessionId } = frame;
          this.threads.deltas(sessionId, frame.epoch, frame.deltas);
          // The thread feed's watch has the host send a Slack turn's text whether or not a browser reads it.
          // A browser can resubscribe before its new watch reaches us. While its old lease
          // still has the host sending, give that browser the same first frame as before.
          if (this.unread.has(sessionId) && (this.watches.get(sessionId) ?? 0) <= this.now()) {
            this.deps.telemetry?.liveFrame(sessionId, frame.deltas, true);
            return true;
          }
          // Each stamped delta notes when it got here (design 022, 8.2).
          const c = Date.now();
          const deltas = frame.deltas.map((d) => (d && typeof d.at === "number" ? { ...d, hops: { ...d.hops, c } } : d));
          // `afterSeq` is the thread writer's: Live's subscribers do not have it yet (design 029, 4.3.1).
          const push = { epoch: frame.epoch, deltas: deltas.map((d) => (d && typeof d === "object" && "afterSeq" in d ? (({ afterSeq: _, ...delta }) => delta)(d) : d)) } as unknown as DeltaPush;
          const asked = this.watched;
          const published = this.deps.live().publish(`deltas:${sessionId}`, push);
          const counts = this.deps.telemetry?.liveFrame(sessionId, frame.deltas, false);
          this.deps.waitUntil(
            published.then((said) => {
              if (said?.watched === false && asked === this.watched) this.unread.add(sessionId);
              if (said?.watched && counts) for (const count of counts) count.watched = true;
            }, () => undefined),
          );
        }
        return true;
      }
      case "subagent-progress": {
        // The log fences an older epoch itself.
        if (this.hasRow(frame.sessionId) && Array.isArray(frame.progress)) {
          this.deps.waitUntil(
            this.log(frame.sessionId)
              .progress({ sessionId: frame.sessionId, organizationId: this.deps.organizationId() }, frame.epoch, frame.progress)
              .catch(() => {}),
          );
        }
        return true;
      }
      default:
        return false;
    }
  }

  /** One journal batch, after the session's previous ones: stored, mirrored to the row, acked. */
  journal(sessionId: string, epoch: number, events: Extract<CalvinHostToGatewayV4, { t: "journal" }>["events"]): Promise<void> {
    const received = performance.now();
    // A frame naming a session with no runner row here is dropped (spec 36.3).
    if (!this.hasRow(sessionId)) {
      console.warn(JSON.stringify({ level: "warn", event: "computer.journal_unknown_session", sessionId }));
      return Promise.resolve();
    }
    if (!Number.isInteger(epoch) || !Array.isArray(events)) return Promise.resolve();
    // One stub while batches are out: its calls reach the log in the order they are made.
    const chain = this.chains.get(sessionId) ?? { log: this.log(sessionId), last: Promise.resolve(), out: 0, held: 0 };
    const { log } = chain;
    // Said beside the append, not after it: what extends a reply that exists is shown without waiting for the log.
    if (events.length) this.threads.events(sessionId, epoch, events);
    // Sent as the frame comes, not when the batches before it are answered: the log takes them one at a time in
    // the order they were sent and refuses one whose predecessor it does not hold (`gap`), so a burst of batches is
    // held after one answer's time, not one for each. A writer of an older epoch is fenced by the log itself
    // (`stale_epoch`, in `appended`).
    // An empty batch is the host asking for the epoch it is missing (a held frame past its deadline,
    // review r3 P1-1): answered as a stale batch is, rate-limited. At the log's epoch it is nothing.
    // The epoch is the SessionLog's (spec 40.10): read there, never kept here.
    let sent = received;
    let sentAt = 0;
    let sessionsOut = 0;
    const send = () => {
      // The other sessions of this Computer with an append out now (telemetry: is the Computer what they share).
      for (const [id, c] of this.chains) if (id !== sessionId && c.out > 0) sessionsOut++;
      chain.out++;
      sent = performance.now();
      sentAt = Date.now();
      return new Promise<AppendResult | Awaited<ReturnType<SessionLogRpc["epochTail"]>>>((resolve) =>
        resolve(events.length ? log.append(this.identity(sessionId), epoch, events) : log.epochTail(this.identity(sessionId))),
      ).then(
        (value) => ({ value, at: performance.now(), wall: Date.now() }),
        (error: unknown) => ({ error, at: performance.now(), wall: Date.now() }),
      );
    };
    // At most `JOURNAL_OUT_MOST` out; one past that waits for its turn, and so does every one behind it, or it
    // would reach the log first.
    const held = chain.held > 0 || chain.out >= JOURNAL_OUT_MOST;
    if (held) chain.held++;
    let out = held ? undefined : send();
    // Answers are taken in the order of their batches: the row, the ack and the writer never hear a later one first.
    const run = async () => {
      if (!out) {
        chain.held--;
        out = send();
      }
      const answer = await out;
      chain.out--;
      const ran = performance.now();
      if ("error" in answer) throw answer.error;
      if (!events.length) {
        const at = answer.value as Awaited<ReturnType<SessionLogRpc["epochTail"]>>;
        return at && epoch < at.epoch ? this.staleEpoch(sessionId) : undefined;
      }
      const result = answer.value as AppendResult;
      if (result.ok) this.threads.committed(sessionId, epoch, result.ack);
      this.appended(sessionId, epoch, result);
      const acked = performance.now();
      this.deps.telemetry?.journaled({
        sessionId,
        epoch,
        events,
        appendMs: answer.at - sent,
        chainWaitMs: ran - answer.at,
        preMs: sent - received,
        postMs: acked - ran,
        ...(result.ok ? { ackMs: acked - received } : {}),
        sentAt,
        answeredAt: answer.wall,
        sessionsOut,
        result,
      });
    };
    const next = chain.last.then(run).catch((error: unknown) => {
      console.error(JSON.stringify({ level: "error", event: "computer.journal_append_failed", sessionId, message: String(error) }));
    });
    chain.last = next;
    this.chains.set(sessionId, chain);
    void next.finally(() => {
      if (chain.last === next) this.chains.delete(sessionId);
    });
    return next;
  }

  private appended(sessionId: string, epoch: number, result: AppendResult): void {
    if (result.ok) {
      this.mirror(sessionId, result.summary);
      this.deps.send({ t: "journal-ack", sessionId, epoch, seq: result.ack });
      return;
    }
    if (result.reason === "stale_epoch") {
      // The log moved on (a recovery the host has not adopted): the row follows, and the host is told
      // the epoch with its tail (at most once per session per STALE_EPOCH_RESEND_MS).
      this.staleEpoch(sessionId);
      return;
    }
    // A gap: the host skipped events. Its socket is closed; it reconnects and resends from the last ack.
    console.warn(JSON.stringify({ level: "warn", event: "computer.journal_gap", sessionId, epoch, ack: result.ack }));
    const now = this.now();
    if (now - this.gapClosedAt >= GAP_CLOSE_INTERVAL_MS) {
      this.gapClosedAt = now;
      this.deps.closeHost(4010, "journal gap");
      this.deps.telemetry?.recovery("gap_4010", { sessionId, data: { epoch } });
    }
  }

  /** Whether this Computer holds the session's runner row: a read by the unique index. */
  private hasRow(sessionId: string): boolean {
    return typeof sessionId === "string" && [...this.deps.sql.exec("SELECT 1 FROM sessions WHERE session_id = ?", sessionId)].length > 0;
  }

  /** The runner's facts the log's summary carries (spec 35.4): the open turn and the settings. Nothing else is kept here. */
  private mirror(sessionId: string, s: LogSummary): void {
    const settings = s.settings;
    this.deps.sql.exec(
      `UPDATE sessions SET active_turn_id = ?, updated_at = ?,
         model = COALESCE(?, model), mode = COALESCE(?, mode), speed = COALESCE(?, speed),
         effort = CASE WHEN ? THEN ? ELSE effort END
       WHERE session_id = ?`,
      s.activeTurnId,
      this.now(),
      settings?.model ?? null,
      settings?.mode ?? null,
      settings?.speed ?? null,
      settings ? 1 : 0,
      settings?.effort ?? null,
      sessionId,
    );
  }

  private identity(sessionId: string): { sessionId: string; organizationId: string } {
    return { sessionId, organizationId: this.deps.organizationId() };
  }

  /**
   * The host's socket closed: what waits on it fails now. Its runners outlive it (a restart, a release, a lost
   * link), so no turn is judged while it is away, however long: its next `hello` says which it still holds.
   */
  onHostClosed(): void {
    for (const id of [...this.pending.keys()]) {
      this.settle(id, { error: { code: "computer_unavailable", message: "The computer disconnected. Retry.", status: 503, retryable: true, retryAfterMs: RETRY_COMPUTER_MS } });
    }
    this.lostWithMachine();
  }

  /** Turns whose machine went are recovered now: no `hello` can bring their runners back. */
  lostWithMachine(): void {
    if (this.deps.machineGone() && this.activeCount() > 0) this.deps.waitUntil(this.deps.scheduleRecover(this.now()));
  }

  /**
   * After the welcome: the epoch of every journal the log is ahead of (before anything else for it),
   * the relay's access lists, and a look at writers lost while the host was away.
   */
  onHello(journals: CalvinJournalReport[] = [], refuse?: (frame: Extract<CalvinGatewayToHost, { t: "journal-retired" }>) => boolean): void {
    const missing = new Set<string>();
    this.deps.telemetry?.hostBack();
    if (!this.v4Host()) return;
    for (const j of Array.isArray(journals) ? journals : []) {
      if (!j || typeof j.sessionId !== "string" || !Number.isInteger(j.epoch)) continue;
      // A recovery in flight sends `epoch` itself once it commits (the host is connected by then).
      if (this.epochSends.has(j.sessionId)) continue;
      if (!this.hasRow(j.sessionId)) {
        // Only unknown journals pay for proof, off the welcome and dispatch paths.
        if (refuse && missing.size < 32 && !missing.has(j.sessionId) && isSessionId(j.sessionId) && j.epoch > 0 && Number.isSafeInteger(j.lastSeq) && j.lastSeq > 0) {
          missing.add(j.sessionId);
          this.deps.waitUntil(this.checkRetirement(j, refuse));
        }
        continue;
      }
      this.helloEpoch(j.sessionId, j.epoch, Number.isInteger(j.lastSeq) ? j.lastSeq : 0);
    }
    this.helloOwed();
    if (this.activeCount() > 0) this.deps.waitUntil(this.deps.scheduleRecover(this.now() + RECOVER_AFTER_MS));
  }

  /**
   * Before tracks a Slack thread could have a different session id. The journal of such an id is retired when no row
   * here can run it: none has the id, and the thread's row is another session's (`successor`: the id Slack gives the
   * thread now; `other`: any other, created later for the same thread) or there is none (`no_row`). An id comes back
   * only by `start`, which the Org owes once, when it makes the session, and it makes no id twice; were it to, the
   * start's first frame opens the mirror on the host, which forgets the refusal. Stored state decides, read again after
   * the last RPC. Anything short of that keeps the journal (the host retries as before) and says why.
   */
  private async checkRetirement({ sessionId, epoch, lastSeq }: CalvinJournalReport, refuse: (frame: Extract<CalvinGatewayToHost, { t: "journal-retired" }>) => boolean) {
    const r = await this.retirementOf(sessionId, epoch, lastSeq).catch(() => "error" as const);
    if (typeof r === "string") return this.deps.telemetry?.recovery("journal_kept", { sessionId, reason: r, data: { epoch } });
    if (refuse({ t: "journal-retired", sessionId, epoch, lastSeq, unstoredTail: r.unstoredTail })) {
      this.deps.telemetry?.recovery("journal_retired", { sessionId, reason: r.proof, data: { epoch, unstored_tail: r.unstoredTail } });
    }
  }

  /** Why the journal is not proven retired, or the proof and how many of its events the log never stored. */
  private async retirementOf(sessionId: string, epoch: number, lastSeq: number) {
    const old = await this.log(sessionId).slackJournal(this.identity(sessionId));
    if (!old) return "no_origin";
    if (old.epoch !== epoch || old.ack > lastSeq) return "log_differs";
    const key = sessionKey(old.teamId, old.channelId, old.threadTs);
    const successor = slackSessionIdNow(key);
    if (successor === sessionId) return "canonical";
    const unstoredTail = lastSeq - old.ack;
    const holder = this.rowByKey(key)?.sessionId;
    // No await since the log's answer: the rows are as read.
    if (holder === undefined) return this.hasRow(sessionId) ? "row_changed" : { proof: "no_row", unstoredTail };
    const next = await this.log(holder).slackJournal(this.identity(holder));
    if (!next || next.createdAt <= old.createdAt || sessionKey(next.teamId, next.channelId, next.threadTs) !== key) return "successor_differs";
    const row = this.rowByKey(key);
    if (!row || row.sessionId !== holder || row.bot || row.originType !== "slack" || this.hasRow(sessionId)) return "row_changed";
    return { proof: holder === successor ? "successor" : "other", unstoredTail };
  }

  /**
   * One journal of a `hello` against the log's epoch and tail (spec 40.10): `epoch` when the log is ahead
   * (0: a file torn before its epoch line), or at the same epoch with stored events the host lacks; the host
   * appends only what it lacks. Frames for the session wait on it.
   */
  private helloEpoch(sessionId: string, epoch: number, lastSeq: number): void {
    // One tail read at a time (2027-01-02): a host reporting several journals had each tail read at once, and
    // together they put the Computer past its isolate's memory limit on every hello.
    const prior = this.helloTails;
    const run: Promise<void> = (async (): Promise<void> => {
      await prior;
      try {
        const t = await this.log(sessionId).epochTail(this.identity(sessionId));
        if (t && this.v4Host() && (t.epoch > epoch || (t.epoch === epoch && lastSeq < t.lastSeq))) {
          this.sendEpoch(sessionId, t);
          this.deps.telemetry?.recovery("epoch_sent", { sessionId, reason: "hello", ok: true, data: { epoch: t.epoch, events: t.tail.length, attempt: 0 } });
        }
      } catch (error) {
        console.error(JSON.stringify({ level: "error", event: "computer.epoch_send_failed", sessionId, final: true, message: String(error) }));
      }
    })().finally(() => {
      if (this.epochSends.get(sessionId) === run) this.epochSends.delete(sessionId);
    });
    this.helloTails = run;
    this.epochSends.set(sessionId, run);
    this.deps.waitUntil(run);
  }

  /** The last hello tail read queued (`helloEpoch`): the next waits for it. Never rejects. */
  private helloTails: Promise<void> = Promise.resolve();

  /** The runners a host has as it connects: known before its welcome, as input may follow that at once. Any other session has none. */
  runnersAre(reports: CalvinSessionReport[], machine: string | null = null): void {
    const of = Object.fromEntries(reports.map((report) => [report.key, featuresOf(report)]));
    // Only the sessions of the machine that said hello (work 224): another machine's runners are not in its list.
    this.deps.sql.exec(
      `WITH said AS (SELECT key, value FROM json_each(?))
       UPDATE sessions SET runner_features = (SELECT value FROM said WHERE key = runner_key)
       WHERE runner_features IS NOT (SELECT value FROM said WHERE key = runner_key) AND host_machine IS ?`,
      JSON.stringify(of),
      machine,
    );
  }

  /** A runner's report: subagents keep the computer busy; a runner that stopped mid-turn is looked at later. */
  reported(report: CalvinSessionReport): void {
    const subagents = typeof report.subagents === "number" && report.subagents > 0 ? Math.floor(report.subagents) : 0;
    this.deps.sql.exec(
      "UPDATE sessions SET subagents = ?, runner_features = ? WHERE runner_key = ?",
      subagents,
      featuresOf(report),
      report.key,
    );
    if (!isGone(report.status)) this.deps.sql.exec("UPDATE sessions SET start_sent_at = NULL WHERE runner_key = ? AND start_sent_at IS NOT NULL", report.key);
    else {
      const row = this.rowByKey(report.key);
      if (row?.activeTurnId) this.deps.waitUntil(this.deps.scheduleRecover(this.now() + RECOVER_AFTER_MS + 1_000));
    }
  }

  private activeCount(): number {
    return (
      [
        ...this.deps.sql.exec<{ n: number }>(
          `SELECT COUNT(*) AS n FROM sessions WHERE active_turn_id IS NOT NULL`,
        ),
      ][0]?.n ?? 0
    );
  }

  /**
   * The recovery tick (alarm purpose `recover`). With no host, every active session's writer is lost once
   * the machine is gone, and none before (`onHostClosed`); with a host, a session whose turn is open while
   * its runner reported stopped (or nothing) and the log has heard nothing for RECOVER_AFTER_MS. Each is
   * recovered under the log's epoch + 1, and a connected host is told the new epoch at once.
   */
  async recoverTick(): Promise<void> {
    const now = this.now();
    const host = this.v4Host();
    let rows: ApiRow[];
    let deferred = 0;
    const reason = this.deps.host() ? "runner_stopped" : "host_gone";
    if (!this.deps.host()) {
      if (!this.deps.machineGone()) return;
      rows = [
        ...this.deps.sql.exec<Record<string, SqlStorageValue>>(
          `${ROW_SELECT} WHERE active_turn_id IS NOT NULL`,
        ),
      ] as unknown as ApiRow[];
    } else {
      if (!host) return;
      rows = [
        ...this.deps.sql.exec<Record<string, SqlStorageValue>>(
          `${ROW_SELECT} WHERE active_turn_id IS NOT NULL AND (status IS NULL OR status IN ('stopped', 'error'))`,
        ),
      ] as unknown as ApiRow[];
      const later = rows.filter((r) => r.updatedAt > now - RECOVER_AFTER_MS);
      rows = rows.filter((r) => !later.includes(r));
      deferred = later.length;
      if (later.length) {
        const next = Math.min(...later.map((r) => r.updatedAt)) + RECOVER_AFTER_MS + 1;
        await this.deps.scheduleRecover(next);
      }
    }
    if (rows.length || deferred) this.deps.telemetry?.recovery("recover_alarm", { reason, data: { sessions: rows.length, deferred } });
    for (const row of rows) {
      try {
        await this.recover(row);
      } catch (error) {
        console.error(JSON.stringify({ level: "error", event: "computer.session_recover_failed", sessionId: row.sessionId, message: String(error) }));
      }
    }
  }

  /**
   * One session's recovery, registered with the in-flight `epoch` sends so that Slack deliveries and
   * host calls for it wait until the frame has gone (review r2 P1-1), and `onHello` defers to it.
   */
  private recover(row: ApiRow): Promise<void> {
    const sessionId = row.sessionId;
    const prior = this.epochSends.get(sessionId);
    const run = (async () => {
      if (prior) await prior;
      await this.recoverNow(row);
    })();
    // What waiters hold never rejects (recoverTick logs the failure); the slot clears when it settles.
    const held: Promise<void> = run
      .catch(() => undefined)
      .finally(() => {
        if (this.epochSends.get(sessionId) === held) this.epochSends.delete(sessionId);
      });
    this.epochSends.set(sessionId, held);
    return run;
  }

  /** Spec 40.10: the log's epoch is read (`epochTail`), then `recover` under epoch + 1; read again when refused. */
  private async recoverNow(row: ApiRow): Promise<void> {
    const identity = this.identity(row.sessionId);
    const log = this.log(row.sessionId);
    for (let attempt = 0; attempt < RECOVER_READS; attempt++) {
      const epoch = ((await log.epochTail(identity))?.epoch ?? 0) + 1;
      const began = performance.now();
      const result = await log.recover({ ...identity, epoch, at: new Date(this.now()).toISOString() });
      console.log(JSON.stringify({ level: "info", event: "computer.session_recovered", sessionId: row.sessionId, epoch, ok: result.ok }));
      this.deps.telemetry?.recovery("session_recovered", {
        sessionId: row.sessionId,
        ms: performance.now() - began,
        ok: result.ok,
        ...(result.ok ? {} : { reason: result.reason }),
        data: { epoch: result.ok ? epoch : result.logEpoch, ...(result.ok ? { events: result.stats?.rows ?? 0 } : {}) },
      });
      if (!result.ok) continue;
      // The `epoch` frame in the same turn as the answer: no frame carrying the new epoch can go before it.
      this.mirror(row.sessionId, result.summary);
      if (this.v4Host()) {
        this.sendEpoch(row.sessionId, result.tail);
        this.deps.telemetry?.recovery("epoch_sent", { sessionId: row.sessionId, reason: "recover", ok: true, data: { epoch: result.tail.epoch, events: result.tail.tail.length, attempt: 0 } });
      }
      return;
    }
    // Refused each time: another recovery is moving the log. The host is told where it is.
    await this.sendTail(row.sessionId, "recover");
  }

  // ---------------------------------------------------------------- epochs (recovery-fix.md)

  /** In-flight `epoch` sends by session: frames for that session wait for them. */
  private readonly epochSends = new Map<string, Promise<void>>();
  /** When each session's `epoch` frame last went, for the stale_epoch resend limit. */
  private readonly epochSentAt = new Map<string, number>();

  private sendEpoch(sessionId: string, t: EpochTail): void {
    this.epochSentAt.set(sessionId, this.now());
    if (this.epochSentAt.size > APPLIED_MAX) this.epochSentAt.delete(this.epochSentAt.keys().next().value!);
    this.deps.send({ t: "epoch", sessionId, epoch: t.epoch, startSeq: t.startSeq, lastSeq: t.lastSeq, tail: t.tail });
  }

  /** A batch under an epoch the log left: `epoch` again, at most once per session per STALE_EPOCH_RESEND_MS. */
  private staleEpoch(sessionId: string): void {
    if (this.now() - (this.epochSentAt.get(sessionId) ?? -Infinity) < STALE_EPOCH_RESEND_MS) return;
    console.warn(JSON.stringify({ level: "warn", event: "computer.journal_stale_epoch", sessionId }));
    this.deps.telemetry?.recovery("stale_epoch", { sessionId });
    void this.pushEpoch(sessionId, "stale");
  }

  /** Reads the log's tail and sends `epoch`; frames for the session wait on it (hostCall, slackDelivery). */
  private pushEpoch(sessionId: string, cause: EpochCause): Promise<void> {
    const inFlight = this.epochSends.get(sessionId);
    if (inFlight) return inFlight;
    // Claimed now, so a repeat within the read does not send twice.
    this.epochSentAt.set(sessionId, this.now());
    // A recovery may chain onto this send and take the slot; only this send's own entry is cleared.
    const slot: { run?: Promise<void>; done?: boolean } = {};
    const run = (async () => {
      try {
        await this.sendTail(sessionId, cause);
      } finally {
        slot.done = true;
        if (slot.run && this.epochSends.get(sessionId) === slot.run) this.epochSends.delete(sessionId);
      }
    })();
    slot.run = run;
    if (!slot.done) this.epochSends.set(sessionId, run);
    this.deps.waitUntil(run);
    return run;
  }

  /**
   * Reads the log's tail and sends `epoch`, retrying a failed read (EPOCH_TAIL_RETRY_MS, review r3 P1-1).
   * Never rejects; when every read fails the resend limit is lifted, so the next stale batch asks again.
   */
  private async sendTail(sessionId: string, cause: EpochCause): Promise<void> {
    const began = performance.now();
    for (let attempt = 0; ; attempt++) {
      try {
        const tail = await this.log(sessionId).epochTail({ sessionId, organizationId: this.deps.organizationId() });
        if (!tail || !this.v4Host()) return;
        this.sendEpoch(sessionId, tail);
        this.deps.telemetry?.recovery("epoch_sent", {
          sessionId,
          reason: cause,
          ms: performance.now() - began,
          ok: true,
          data: { epoch: tail.epoch, events: tail.tail.length, attempt },
        });
        return;
      } catch (error) {
        const last = attempt >= EPOCH_TAIL_RETRY_MS.length;
        console.error(JSON.stringify({ level: "error", event: "computer.epoch_send_failed", sessionId, attempt, final: last, message: String(error) }));
        this.deps.telemetry?.recovery(last ? "epoch_sent" : "tail_retry", { sessionId, reason: cause, ms: performance.now() - began, ok: false, data: { attempt, final: last } });
        if (last) {
          this.epochSentAt.delete(sessionId);
          return;
        }
        await new Promise((r) => setTimeout(r, EPOCH_TAIL_RETRY_MS[attempt]));
      }
    }
  }
}

/** Why an `epoch` frame is sent (sessionlog.recovery `reason`). */
type EpochCause = "recover" | "stale" | "hello";

function parseMetadata(raw: string | null): Record<string, string> {
  if (!raw) return {};
  try {
    return JSON.parse(raw) as Record<string, string>;
  } catch {
    return {};
  }
}

/** An inbox entry as a dispatch's dimensions (the dispatch alerts): its id, and its trace when it has one. */
/** The Slack user who posted a turn the Slack actor accepted; never read from a body any other caller wrote. */
function slackPoster(entry: InboxEntry): string | undefined {
  if (entry.actor.via !== "slack" || !entry.body || typeof entry.body !== "object") return undefined;
  const slack = (entry.body as { slack?: { userId?: unknown } }).slack;
  return typeof slack?.userId === "string" && slack.userId ? slack.userId : undefined;
}

function dispatchOf(entry: InboxEntry): { dispatch_id: string; trace_id?: string } {
  return { dispatch_id: entry.id, ...(entry.trace ? { trace_id: entry.trace } : {}) };
}

/** No answer from the host in time: retryable. */
function hostLost(): CalvinApiError {
  return { code: "computer_unavailable", message: "The computer did not answer. Retry.", status: 503, retryable: true, retryAfterMs: RETRY_COMPUTER_MS };
}

/**
 * What needs the person now, as one ref: the oldest open ask's id, or null. Set aside compares
 * against it. Work-tracking step 4 replaces it with `attention.ref`.
 */
export function attentionRef(asks: readonly Ask[]): string | null {
  let oldest: Ask | null = null;
  for (const a of asks) if (a.status === "open" && (!oldest || a.createdAt < oldest.createdAt)) oldest = a;
  return oldest?.id ?? null;
}


export function invalid(field: string, message: string, code = "invalid_request"): ApiReply {
  return { status: 400, error: { code, message, field } };
}

/** A session's speed: `fast` (the default, used when absent) or `standard`. */
type Speed = "fast" | "standard";
const isSpeed = (value: unknown): value is Speed => value === "fast" || value === "standard";
