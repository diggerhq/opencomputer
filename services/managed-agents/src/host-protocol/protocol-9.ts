// Protocol 9 between the gateway and a host (design 029, W1): the machine knows sessions, not Slack threads.
// A draft until the first host publishes 9. Nothing sends or reads these frames yet.
//
// Today's frames (frames.ts) are 6 to 8. A frame 9 does not change is named in UNCHANGED_* and keeps that type, so
// each shape is written once. This directory is the one source of host-protocol types: a computer release that
// speaks 9 takes a copy that CI holds equal, as its bundle cannot import from outside `computer/`.
//
// Invariants:
// - A session is `sessionId` (`cs_…`), in every frame that names one. `key`, `sessionKey` and `from` are not in 9.
//   A frame's `id` is only ever its request's.
// - A frame that names a session twice (an `api`'s spec, a journal's events, deltas) names the same one, or is dropped.
// - What rendering in Slack needs is in `SessionDelivery` and `HostCredentials9.slack`, nowhere else. 10 removes both.
// - `storage` and `owner.dir` name what is on disk. Neither changes for the life of the session, whatever is linked.
// - Bodies (`params`, `result`, an event's or delta's `data`) are the session API's, opaque here.

import type { CalvinApiActor, CalvinDelta, CalvinJournalReport } from "./api-shapes.js";
import type { CalvinApiAttachment, CalvinApiSurface, CalvinGatewayToHost, CalvinHostToGateway } from "./frames.js";
import type { ModelObserved, ModelProfile, ModelRoute } from "./model.js";
import type { CalvinPreviewRequest } from "./previews.js";
import type { SecretRequest, SessionSecret } from "./secrets.js";
import type { CalvinHarness, CalvinRoleSpec, CalvinSessionStatus } from "./session.js";

// ---------------------------------------------------------------- shapes

/** A person as the machine knows them. The host tells two people apart by `dir`: `id` changes when an account is linked. */
export interface Person9 {
  /** The subject: `usr_…`, or `slack:<team>:<user>` for a Slack user linked to no member. */
  id: string;
  /** /data/people/<dir>. */
  dir: string;
  name?: string;
  email?: string;
  gitName: string;
  gitEmail: string;
}

/**
 * The names a session's files have on the machine, made once from its creation seed K: today's runner key for every
 * session created before the floor is 9.
 */
export interface SessionStorage {
  /** `safeKey(K)`: the workspace, worktrees, branch and snapshots. One path component. */
  dir: string;
  /** The first 24 hex digits of SHA-256 of K in UTF-8: its CODEX_HOME. */
  codexName: string;
}

/** Who writes the session's output to its thread. Always said, never inferred from `origin`: a child of a Slack thread has that origin and no thread. */
export type SessionDelivery =
  /** The platform, or nobody. The machine makes no Slack client. */
  | { mode: "plain" }
  | {
      mode: "slack";
      team: string;
      channel: string;
      threadTs: string;
      /** What the runner puts in its buttons' ids, for the gateway to find the session by. The old runner key where there is one, so old clicks and new read alike. */
      buttonAddress: string;
      /** The owner's Slack user, when they have one: who may press the owner's buttons, and whose name an echo is posted under. */
      ownerSlackId?: string;
    };

export type PermissionMode9 = "default" | "acceptEdits" | "bypassPermissions" | "plan" | "dontAsk" | "auto";

export interface SessionSpec9 {
  sessionId: string;
  storage: SessionStorage;
  owner: Person9;
  /** Where it was started, for the API. Says nothing of where output goes. */
  origin: { type: string; client?: string };
  delivery: SessionDelivery;
  metadata?: Record<string, string>;
  title: string;
  mode: PermissionMode9;
  model?: string;
  effort?: string;
  speed?: "fast" | "standard";
  /** The harness's conversation, as last reported. Absent: a new one. */
  sdkSessionId?: string;
  /** Absent: claude. */
  harness?: CalvinHarness;
  /** Selects a restricted session's tools. Absent: a thread like any other. */
  role?: CalvinRoleSpec;
}

/** How the live runner delivers, which a new spec does not change. */
export interface DeliveryReport {
  mode: SessionDelivery["mode"];
  /** The writer epoch this is true of. The gateway ignores a report of another epoch. */
  epoch: number;
  /** The last journal seq whose output the runner has finished writing to Slack: where another writer may take over. Absent in `plain`. */
  through?: number;
}

export interface SessionReport9 {
  sessionId: string;
  status: CalvinSessionStatus;
  sdkSessionId?: string;
  runnerVersion?: string;
  /** The hash of the host-runner frames of the runner's release. */
  runnerWire?: string;
  model?: string;
  effort?: string;
  speed?: "fast" | "standard";
  mode?: PermissionMode9;
  harness?: CalvinHarness;
  error?: string;
  /** Running subagents. Absent: 0. */
  subagents?: number;
  /** A shared file's uploads under way. Absent: 0. */
  uploads?: number;
  /** Absent: not known (a runner from before 9, found again by a newer host). The gateway keeps what it last knew. */
  delivery?: DeliveryReport;
  /** What this runner takes, as `hello.features`: it may be older than its host. */
  features?: string[];
}

/** Held in memory only. */
export interface HostCredentials9 {
  /** Null: no Slack is connected, or a pool computer. */
  slack: { botToken: string; botUserId: string; teamId?: string } | null;
}

export type ModelRoute9 = Extract<ModelRoute, { mode: "profile" | "refuse" }>;
export type ModelRoutes9 = Partial<Record<CalvinHarness, ModelRoute9>>;

// ---------------------------------------------------------------- gateway → host

type GatewayFrame<T extends CalvinGatewayToHost["t"]> = Extract<CalvinGatewayToHost, { t: T }>;
type HostFrame<T extends CalvinHostToGateway["t"]> = Extract<CalvinHostToGateway, { t: T }>;

/** Gateway → host frames that are the same in 9. */
export const UNCHANGED_TO_HOST = [
  "previews", "previewed", "assign", "refresh-clones", "token", "secret-asked", "connection-asked", "model-request",
  "watch", "block", "journal-ack", "epoch", "access", "revoked", "ci-assign", "ci-status", "ci-drain", "ci-marker",
] as const satisfies ReadonlyArray<CalvinGatewayToHost["t"]>;

export type GatewayToHost9 =
  /** The last frame before either side speaks 9 to the other. A host whose hello said 9 takes no other number. */
  | (Omit<GatewayFrame<"welcome">, "protocol" | "credentials" | "people" | "models"> & {
      protocol: 9;
      credentials: HostCredentials9;
      people: Person9[];
      models?: ModelRoutes9;
    })
  | { t: "people"; people: Person9[] }
  /** Replaces the welcome's, `models` as a whole map. */
  | { t: "credentials"; credentials: HostCredentials9; models?: ModelRoutes9 }
  | { t: "secrets"; sessionId: string; secrets: SessionSecret[] }
  | { t: "connection-granted"; sessionId: string; service: string }
  | { t: "model"; sessionId: string; model: ModelRoute9 }
  /** Have a runner up with no input. The role is the spec's. Answered by `started`. */
  | { t: "start"; id: string; session: SessionSpec9; epoch: number; lastSeq: number; secrets?: SessionSecret[]; model?: ModelRoute9 }
  /** One operation of the session API, named by its method. Answered by `api-result`. */
  | {
      t: "api";
      id: string;
      sessionId: string;
      method: string;
      params: unknown;
      attachments?: CalvinApiAttachment[];
      actor: CalvinApiActor;
      /** The idempotency scope: the caller. */
      member: string;
      idempotencyKey?: string;
      requestId?: string;
      /** For a host that may not know the session. `session.sessionId` is `sessionId`. */
      session?: SessionSpec9;
      epoch?: number;
      lastSeq?: number;
      secrets?: SessionSecret[];
      model?: ModelRoute9;
      surfaceId?: string;
      surfaces?: CalvinApiSurface[];
    }
  | GatewayFrame<(typeof UNCHANGED_TO_HOST)[number]>;

// ---------------------------------------------------------------- host → gateway

/**
 * What a hello of any protocol says in the same place, for good: enough to choose how to read the rest, or to refuse
 * the host without reading it.
 */
export interface HelloHead {
  t: "hello";
  protocol: number;
  hostId: string;
  version: string;
}

/** Host → gateway frames that are the same in 9. */
export const UNCHANGED_TO_GATEWAY = [
  "workspace", "disk", "model-response", "started", "api-result", "journal", "subagent-progress", "ci-result",
] as const satisfies ReadonlyArray<CalvinHostToGateway["t"]>;

/** Host → gateway frames of protocols below 6, which no host sends: not in 9. */
export const GONE_TO_GATEWAY = ["probed", "model-health", "wake"] as const satisfies ReadonlyArray<CalvinHostToGateway["t"]>;

export type Delta9 = CalvinDelta & {
  /** The last journal seq written before this text: a reader applies the delta after that event. */
  afterSeq?: number;
};

export type HostToGateway9 =
  | (HelloHead & {
      protocol: 9;
      sessions: SessionReport9[];
      journals?: CalvinJournalReport[];
      profiles?: ModelProfile[];
      /** What this host takes within 9: a host ships it before the gateway sends it, with no new number. */
      features?: string[];
    })
  | { t: "session"; report: SessionReport9 }
  /** `sessionId` is absent when a helper several sessions share asks. `history` is a storage path of its own, never made from the id. */
  | (Omit<HostFrame<"token">, "sessionKey"> & { sessionId?: string })
  | { t: "preview"; id: string; sessionId: string; req: CalvinPreviewRequest }
  | { t: "unpreview"; id: string; sessionId: string; req: { name: string } }
  /** These two only from a session delivered to Slack. In `plain` they are asks in the journal, and in 10 always. */
  | { t: "secret-request"; id: string; sessionId: string; req: SecretRequest }
  | { t: "connection-request"; id: string; sessionId: string; req: { service: string; reason: string } }
  | { t: "out-of-credits"; sessionId: string }
  | { t: "model-bound"; sessionId: string; mode: ModelRoute9["mode"]; profile?: string; key?: string }
  | ({ t: "model-observed"; sessionId: string } & Omit<ModelObserved, "sessionKey">)
  | { t: "model-denied"; sessionId: string; model: string; fallbackTo: string }
  | { t: "delta"; sessionId: string; epoch: number; deltas: Delta9[] }
  | HostFrame<(typeof UNCHANGED_TO_GATEWAY)[number]>;
