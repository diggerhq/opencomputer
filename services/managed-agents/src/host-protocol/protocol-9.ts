// Protocol 9 between the gateway and a host (design 029, W1): the machine knows sessions, not Slack threads.
// A draft until the first host publishes 9: until then it may change with no new number. Only the gateway's bridge
// (actors/computer/host-bridge.ts) turns these into frames.ts's 6 to 8 and back.
//
// A frame 9 does not change is named in UNCHANGED_* and keeps its type, so each shape is written once. The source
// moves to `computer/contracts/host/` with the first host release that speaks 9, and this package imports it.
//
// Invariants:
// - A session is `sessionId` (`cs_…`), in every frame that names one. `key`, `sessionKey` and `from` are not in 9.
//   A frame's `id` is only ever its request's.
// - A frame that names a session twice (an `api`'s spec, a journal's events, deltas) names the same one, or is refused.
// - What rendering in Slack needs is in `SessionDelivery` and `HostCredentials9.slack`, and in `ApiInput9`'s
//   `slack-…` forms, nowhere else. 10 removes all three.
// - `storage` and `owner.dir` name what is on disk. Neither changes for the life of the session, whatever is linked.
// - Bodies (`params`, `result`, an event's or delta's `data`) are the session API's, opaque here. What only the gateway
//   may say of an input is beside `params`, never in it.
// - A capability in FEATURES_9 is used only when the one who must do it named it. Missing is unsupported: it is never
//   inferred from a version, or from the runner before.

import type { CalvinApiActor, CalvinDelta, CalvinJournalReport } from "./api-shapes.js";
import type { CalvinApiAttachment, CalvinGatewayToHost, CalvinHostToGateway } from "./frames.js";
import type { ModelObserved, ModelProfile, ModelRoute } from "./model.js";
import type { CalvinPreviewRequest } from "./previews.js";
import type { SecretRequest, SessionSecret } from "./secrets.js";
import type { CalvinHarness, CalvinRoleSpec, CalvinSessionStatus } from "./session.js";

// ---------------------------------------------------------------- shapes

/** What a host or a runner may say it can do within 9, in `features`: it ships before the gateway asks for it, with no new number. */
export const FEATURES_9 = [
  /** Takes `ApiInput9`'s `typed` form. */
  "typed-input",
  /** Sends `afterSeq` on every delta, and answers `open-blocks`. */
  "previews",
  /** Answers `delivery-drain`. */
  "delivery-handover",
] as const;

/**
 * A person's folder and how their commits are signed. A people list updates these, matched by `dir`, and nothing else:
 * not who owns a session, nor what anyone may do. One member can have two folders, and a folder's person can be linked.
 */
export interface Home9 {
  /** /data/people/<dir>. */
  dir: string;
  name?: string;
  email?: string;
  gitName: string;
  gitEmail: string;
}

/** A session's owner. */
export interface Owner9 extends Home9 {
  /** The subject: `usr_…`, or `slack:<team>:<user>` for a Slack user linked to no member. Opaque: never parsed. Null: not known, and then nobody is the owner. */
  id: string | null;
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

/**
 * Which writer a session's output is assigned to: grows by one each time the writer changes, either way. 0: the first.
 * Not the journal's epoch, which moves when a runner is lost and says nothing of who writes to Slack.
 */
export interface DeliveryAssignment {
  generation: number;
  /** The surface written to. Absent: none, or a thread from before surfaces had ids. */
  surfaceId?: string;
}

/** Who writes the session's output to its thread. Always said, never inferred from `origin`: a child of a Slack thread has that origin and no thread. */
export type SessionDelivery = DeliveryAssignment & (
  /** The platform, or nobody. The machine makes no Slack client. */
  | { mode: "plain" }
  | {
      mode: "slack";
      team: string;
      channel: string;
      threadTs: string;
      /** What the runner puts in its buttons' ids, for the gateway to find the session by. The old runner key where there is one, so old clicks and new read alike. */
      buttonAddress: string;
      /** The owner's Slack user, for whose name an echo is posted under. Absent: not known. Who may do what is `ApiInput9.authority`, never this. */
      ownerSlackId?: string;
    }
);

export type PermissionMode9 = "default" | "acceptEdits" | "bypassPermissions" | "plan" | "dontAsk" | "auto";

export interface SessionSpec9 {
  sessionId: string;
  storage: SessionStorage;
  owner: Owner9;
  /** Where it was started, for `session.created`. Says nothing of where output goes. */
  origin: {
    type: string;
    client?: string;
    slack?: { teamId: string; channelId: string; channelName: string | null; threadTs: string; url: string | null };
  };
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

/** How the live runner delivers, which a new spec does not change. It proves nothing about what is still on its way to Slack: that is `delivery-drained`. */
export interface DeliveryReport extends DeliveryAssignment {
  mode: SessionDelivery["mode"];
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

/**
 * What a runner answers when asked to let its delivery go. Another writer takes over only on `drained`: nothing is
 * queued, no answer from Slack is awaited, and what was posted can be found from `receipts`.
 */
export type DrainState =
  /** Still writing. It dispatches nothing new. */
  | { state: "running"; through: number }
  /** An effect whose outcome is not known, such as a post Slack may have taken as the runner before died. */
  | { state: "blocked"; through: number; reason: string; receipts: string }
  | { state: "drained"; through: number; receipts: string };

/** Held in memory only. */
export interface HostCredentials9 {
  /** Null: no Slack is connected, or a pool computer. It replaces the token held before: a disconnected host forgets it. */
  slack: { botToken: string; botUserId: string; teamId?: string } | null;
}

type ProfileRoute9 = Omit<Extract<ModelRoute, { mode: "profile" }>, "owner">;
type RefuseRoute9 = Extract<ModelRoute, { mode: "refuse" }>;
/** Every harness's own route. A harness with none is a refusal that says so. */
export type ModelRoutes9 = Record<CalvinHarness, ProfileRoute9 | RefuseRoute9>;
/** A session's route. `default`: its harness's in `ModelRoutes9`, and a route it had before is dropped. */
export type ModelRoute9 = ProfileRoute9 | RefuseRoute9 | { mode: "default" };

/** A file by a reference that lasts. Who may read it is resolved when it is read, so there is no signed URL here. */
export interface FileRef9 {
  ref: string;
  name: string;
  mimetype: string;
  bytes: number;
}

/** A message, a command or an answer from any surface, said the same way whichever it was. */
export type TypedInput9 =
  | {
      kind: "message";
      /** As the person wrote it. */
      original: string;
      /** As the model reads it. May be empty when there are files. */
      text: string;
      /** `addressed`: the message is to the agent, not only said near it. */
      sender: { id: string; name?: string; addressed: boolean };
      /** Messages held since the last turn, and ones linked in this one, as other people's words. */
      context?: Array<{ kind: "held" | "linked"; author: string | null; text: string; at?: string; files?: FileRef9[] }>;
      files?: FileRef9[];
    }
  | { kind: "command"; original: string; name: string; args: string }
  | { kind: "answer"; askId: string; value: string };

/** A file of a Slack message, as Slack gives it. */
type SlackFile9 = Record<string, unknown>;

/** What only the gateway may say of an operation's input. Beside `params`, which any caller of the API writes. */
export type ApiInput9 = {
  /** Whether who sent it has the owner's rights here (settings, prompt answers). Decided by the gateway: `driver` when the owner is not known. */
  authority: "owner" | "driver";
} & (
  | { as: "typed"; input: TypedInput9 }
  /** Until 10, and only for a session delivered to Slack: the message or the press as Slack has it. */
  | {
      as: "slack-turn";
      turn: { userId: string; ts: string; files?: SlackFile9[]; mentioned?: boolean; mentionedInline?: boolean; context?: unknown[]; linked?: unknown[] };
    }
  | { as: "slack-press"; press: { userId: string; value: string } }
);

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
      people: Home9[];
      models: ModelRoutes9;
    })
  | { t: "people"; people: Home9[] }
  /** Replaces the welcome's, both whole. */
  | { t: "credentials"; credentials: HostCredentials9; models: ModelRoutes9 }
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
      /** The session API's, as any caller may write it: nothing in it is trusted as the gateway's word. */
      params: unknown;
      input?: ApiInput9;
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
      /** The surface the message came from, for the journal. */
      surfaceId?: string;
    }
  /** `delivery-handover`: write nothing new under `generation` and say when what is under way is settled. Answered by `delivery-drained`, more than once until it is. */
  | { t: "delivery-drain"; id: string; sessionId: string; generation: number; surfaceId?: string }
  /** `previews`: every block open now, on a subscribe or a resume. Answered by `open-blocks-result`. `block` still asks for one by id. */
  | { t: "open-blocks"; id: string; sessionId: string }
  /** Answers `preview-cleanup`. `kept`: the name is another registration's, or nothing proves it is this one's; the host stops asking on every answer but an `error`. */
  | { t: "preview-cleaned"; id: string; outcome?: "released" | "gone" | "kept"; error?: string }
  | GatewayFrame<(typeof UNCHANGED_TO_HOST)[number]>;

// ---------------------------------------------------------------- host → gateway

/**
 * What a hello of any protocol says in the same place, for good: enough to choose how to read the rest, or to refuse
 * the host without reading it. `protocol` is an integer.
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
  /**
   * The last journal seq its writer had written, under the frame's `epoch`, before this text: a reader applies the
   * delta after that event. Two deltas made one take the higher. Always there from a runner with `previews`.
   */
  afterSeq?: number;
};

/** A block as far as it has come. `whole` is false when its start is no longer held (a tool's 4 KiB tail, a block over the bound): a reader waits for its completion. */
export interface OpenBlock9 {
  type: string;
  turnId: string;
  data: Record<string, unknown>;
  offset: number;
  whole: boolean;
}

export type HostToGateway9 =
  | (HelloHead & {
      protocol: 9;
      sessions: SessionReport9[];
      journals?: CalvinJournalReport[];
      profiles?: ModelProfile[];
      /** FEATURES_9, and what 6 to 8 name here already. */
      features?: string[];
    })
  | { t: "session"; report: SessionReport9 }
  /** `sessionId` is absent when a helper several sessions share asks. `history` is a storage path of its own, never made from the id. */
  | (Omit<HostFrame<"token">, "sessionKey"> & { sessionId?: string })
  | { t: "preview"; id: string; sessionId: string; req: CalvinPreviewRequest }
  | { t: "unpreview"; id: string; sessionId: string; req: { name: string } }
  /**
   * The host's own: a removed sandbox's name, owed since. `registered` is what the host knows of whose it was: the
   * name is released only from that registration, as another session may have it by now.
   */
  | { t: "preview-cleanup"; id: string; name: string; registered: { sessionId: string } | { runnerKey: string } | { port: number } | null }
  /** These two only from a session delivered to Slack. In `plain` they are asks in the journal, and in 10 always. */
  | { t: "secret-request"; id: string; sessionId: string; req: SecretRequest }
  | { t: "connection-request"; id: string; sessionId: string; req: { service: string; reason: string } }
  | { t: "out-of-credits"; sessionId: string }
  | { t: "model-bound"; sessionId: string; mode: "profile" | "refuse"; profile?: string; key?: string }
  | ({ t: "model-observed"; sessionId: string } & Omit<ModelObserved, "sessionKey">)
  | { t: "model-denied"; sessionId: string; model: string; fallbackTo: string }
  /** All under one `epoch`, the one their writer had. */
  | { t: "delta"; sessionId: string; epoch: number; deltas: Delta9[] }
  | ({ t: "delivery-drained"; id: string; sessionId: string; generation: number; surfaceId?: string } & DrainState)
  | { t: "open-blocks-result"; id: string; sessionId: string; result: { epoch: number; afterSeq: number; blocks: OpenBlock9[] } | "unavailable" }
  | HostFrame<(typeof UNCHANGED_TO_GATEWAY)[number]>;
