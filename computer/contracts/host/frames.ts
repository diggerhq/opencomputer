// Protocol 9 between the gateway and a host, the frames: one JSON object per WebSocket message. What a runner is told
// too is shapes.ts's; what is inside an `api` frame's `input` is input.ts's. Nothing here reaches a runner's socket, so
// this file is in no hash: a change restarts hosts and keeps their runners.
//
// Until the floor is 9 the gateway speaks 6 to 8 inside (services/managed-agents/src/host-protocol/), and its bridge
// (src/actors/computer/host-bridge.ts) alone turns those into these and back. A frame 9 does not change is in
// `Unchanged…`; the gateway's typecheck holds each to its own declaration (test/fixtures/host-protocol-9.ts there).
//
// Invariants:
// - A session is `sessionId`, in every frame that names one. A frame's `id` is only ever its request's.
// - A frame that names a session twice (an `api`'s spec, a journal's events, deltas) names the same one, or is refused.
// - Bodies (`params`, `input`, `result`, an event's or delta's `data`, `receipts`) are opaque to whoever carries them.
// - A capability in FEATURES_9 is used only when the one who must do it named it. Missing is unsupported: it is never
//   inferred from a version, or from the runner before.

import type { Harness9, Home9, HostCredentials9, SessionReport9, SessionSpec9 } from './shapes.js';

/** What a host or a runner may say it can do within 9, in `features`: it ships before the gateway asks for it, with no new number. */
export const FEATURES_9 = [
  /** A runner: takes `ApiInput9`'s `typed` form (input.ts). A host: a runner it starts now does; one that runs says so for itself. */
  'typed-input',
  /** A host: puts `afterSeq` on every delta it sends and answers `open-blocks`, both of itself: no runner says either. */
  'previews',
  /** A runner: lets its delivery go when asked. A host: answers `delivery-drain`. */
  'delivery-handover',
  /**
   * A host: a session that comes with `bot` gets the bot's folder and listed repositories and nothing of a person's or
   * the organization's, its Slack token included. Without it the gateway sends no such session.
   */
  'published-bots',
  /** Host only: can stop replaying an idle journal superseded by a new session on its thread. */
  'journal-retired',
  /** Host only (work 224): answers `capture`. A machine whose host does not is never put to sleep. */
  'capture',
] as const;

// ---------------------------------------------------------------- people, secrets, tokens

export interface SessionSecret9 {
  name: string;
  value: string;
  scope: 'session' | 'user' | 'workspace' | 'bot';
  /** `value` is a file's content, and the variable holds its path. */
  file?: boolean;
  /** Not secret, so never redacted. */
  variable?: boolean;
}

/** What is asked of a person for a session; the gateway posts the button. `reason` is shown with it. */
export interface SecretRequest9 {
  name: string;
  reason: string;
  file?: boolean;
}

/**
 * What a token is for: GitHub (absent too), a one-hour OpenComputer key, a push to the organization's automations or
 * memory repository or to its private mirror of the one repository `repos` names, or presigned URLs of one object of a
 * thread's history.
 */
export type TokenKind9 = 'github' | 'opencomputer' | 'automation-repo' | 'memory-repo' | 'thread-mirror' | 'thread-history';

export interface Token9 {
  /** Empty for `thread-history`. */
  token: string;
  expiresAt: string;
  /** `opencomputer`: the key's API. */
  apiUrl?: string;
  /** `automation-repo`, `memory-repo`: the git remote, without credentials, and its basic-auth user. */
  remoteUrl?: string;
  username?: string;
  /** `thread-history`. */
  putUrl?: string;
  getUrl?: string;
}

// ---------------------------------------------------------------- models

/** A session's route: a profile of the host's model proxy with the values of its variables. */
export interface ProfileRoute9 {
  mode: 'profile';
  profile: string;
  /** Credential values: a frame that carries them is never logged. */
  vars: Record<string, string>;
  /** Names the credential without revealing it: `[A-Za-z0-9._:-]{1,64}`. */
  key: string;
  maxModel?: string;
}
export interface RefuseRoute9 {
  mode: 'refuse';
  /** A sentence for the person. */
  reason: string;
}
/** Every harness's own route. A harness with none is a refusal that says so. */
export type ModelRoutes9 = Record<Harness9, ProfileRoute9 | RefuseRoute9>;
/** A session's route. `default`: its harness's in `ModelRoutes9`, and a route it had before is dropped. */
export type ModelRoute9 = ProfileRoute9 | RefuseRoute9 | { mode: 'default' };

/** A profile as the proxy lists it; the host forwards it unread. */
export interface ModelProfile9 {
  name: string;
  /** Names of the variables a route must carry. */
  vars: string[];
  /** What each harness's adapter needs. Opaque: only the harness names are read. */
  harness: Partial<Record<Harness9, unknown>>;
}

/** What an upstream answered on a credential, relayed by the host unread. `body` is upstream text: parsed, never logged, never shown. */
export interface ModelObserved9 {
  sessionId: string;
  key: string;
  profile: string;
  status?: number;
  /** Lower-case name → value. */
  headers?: Record<string, string>;
  body?: string;
  error?: string;
}

// ---------------------------------------------------------------- the session API, as the frames carry it

export interface Actor9 {
  id: string;
  name: string | null;
  /** `slack | opc | dashboard | api | system`; open. */
  via: string;
  client: string | null;
}

export interface ApiError9 {
  code: string;
  message: string;
  /** Its HTTP status. */
  status: number;
  retryable?: boolean;
  [field: string]: unknown;
}

/** One attachment of a message: its bytes are at the signed URL the gateway answers for it. */
export interface Attachment9 {
  id: string;
  name: string;
  mimetype: string;
  bytes: number;
}

export interface JournalEvent9 {
  id: string;
  seq: number;
  createdAt: string;
  sessionId: string;
  turnId: string | null;
  type: string;
  actor: Actor9 | null;
  data: unknown;
}

/** A journal on the host's disk. */
export interface JournalReport9 {
  sessionId: string;
  /** 0: events with no epoch line yet. */
  epoch: number;
  lastSeq: number;
  /** The epoch's first seq. */
  startSeq?: number;
}

export interface Delta9 {
  type: string;
  sessionId?: string;
  turnId: string | null;
  data: unknown;
  offset: number;
  whole?: boolean;
  /** When the runner made it, and when each hop passed it on (epoch ms). */
  at?: number;
  hops?: { h?: number; c?: number; l?: number };
  /**
   * The last journal seq its writer had written, under the frame's `epoch`, before this text: a reader applies the
   * delta after that event. Two deltas made one take the higher. The host's word (delta-link.ts), not the runner's:
   * always there from a host with `previews`.
   */
  afterSeq?: number;
}

/** A block as far as it has come. `whole` is false when its start is no longer held (a tool's 4 KiB tail, a block over the bound): a reader waits for its completion. */
export interface OpenBlock9 {
  type: string;
  turnId: string;
  data: Record<string, unknown>;
  offset: number;
  whole: boolean;
}

/**
 * What is said when a delivery is asked to let go. Another writer takes over only on `drained`: nothing is queued, no
 * answer from Slack is awaited, and what was posted can be found from `receipts`. Those are the runner's own notes for
 * the next writer: the host and the gateway keep them and hand them on, and read nothing in them.
 */
export type DrainState =
  /** Still writing. It dispatches nothing new. */
  | { state: 'running'; through: number }
  /** An effect whose outcome is not known, such as a post Slack may have taken as the runner before died. */
  | { state: 'blocked'; through: number; reason: string; receipts: unknown }
  | { state: 'drained'; through: number; receipts: unknown };

// ---------------------------------------------------------------- the computer

/** One repository of the organization's workspace. */
export interface WorkspaceRepo9 {
  name: string;
  /** HTTPS clone URL, no credentials. */
  remote: string;
  branch?: string;
  /** `lazy`: cloned only when a session checks it out. */
  clone?: 'eager' | 'lazy';
  /** At most one of each. */
  role?: 'knowledge' | 'memory';
  description?: string;
  language?: string;
  pushedAt?: string;
}

export interface WorkspaceDefinition9 {
  name?: string;
  about?: string;
  repos: WorkspaceRepo9[];
  /** Workspace-root path → source path relative to the release's definitions/ directory. */
  rootFiles?: Record<string, string>;
}

/**
 * The published bot a session runs as, in place of a person. `session.owner` is then the bot's: its folder (`botDir`,
 * subject.ts) and how its commits are signed.
 */
export interface PublishedBot9 {
  id: string;
  /**
   * Which `repos` this is: when the list last changed, in milliseconds since the epoch, given with the change; one more
   * than the last where the clock says no more than that. Frames may arrive out of order: the host follows no list older
   * than one it has seen, so a repository taken away does not come back. It refuses a new one over a minute ahead of its
   * own clock, so a wrong one keeps out the lists made after it for a minute at most, and for as long again as the host's
   * clock is ahead. A list kept out that way comes in once it is made again.
   */
  revision: number;
  /** Every repository it may have, whole each time: one no longer here is taken from its folder. Their order says nothing. */
  repos: BotRepo9[];
}

/** One of them. No role, as the organization's memory and knowledge are not a bot's, and no `clone`: the host decides that. */
export type BotRepo9 = Pick<WorkspaceRepo9, 'name' | 'remote' | 'branch'>;

/** Preview URLs: the host runs the tunnel with `tunnelToken`, and forwards only `ports`, only requests signed with `key` (base64url, 32 bytes). */
export interface PreviewConfig9 {
  tunnelToken: string;
  key: string;
  ports: number[];
}

/** Who may attach to a session; `members: null` is every member of the organization. */
export interface SessionAccess9 {
  sessionId: string;
  owner: string;
  members: string[] | null;
  /** The organization's admins (`usr_…`), who may also open terminals in the session; attaching follows `members`. */
  admins?: string[];
}

/** A CI job's runner size: vCPU x GiB. */
export type CiSize9 = '2x8' | '4x16' | '8x32';

/** oc-ci's status; only the fields the gateway reads are declared. */
export interface CiStatus9 {
  ready?: boolean;
  draining?: boolean;
  slots?: number;
  freeSlots?: number;
  reason?: string;
  sizes?: CiSize9[];
  [field: string]: unknown;
}

// ---------------------------------------------------------------- gateway → host

/** The same in 9 as before it. */
export type UnchangedToHost =
  /** The previews config changed. Before the `previewed` it causes. */
  | { t: 'previews'; preview: PreviewConfig9 }
  /** Answers `preview` and `unpreview` (`{ url: "", name, port: 0 }`). `error` is a sentence for the model. */
  | { t: 'previewed'; id: string; result?: { url: string; name: string; port: number }; error?: string }
  /** A pool computer was claimed: the host keeps this identity and dials again as it. */
  | { t: 'assign'; organizationId: string; hostToken: string; gatewayUrl: string }
  /** Someone is typing a new thread's first message: fetch the clones of this `dir` now. A hint, answered by nothing. */
  | { t: 'refresh-clones'; person: string }
  | { t: 'token'; id: string; result?: Token9; error?: string }
  | { t: 'secret-asked'; id: string; error?: string }
  | { t: 'connection-asked'; id: string; error?: string }
  /** A request of the gateway's own through a profile. Answered by `model-response`. */
  | {
      t: 'model-request';
      id: string;
      profile: string;
      vars: Record<string, string>;
      method: string;
      /** One of the profile's routes. */
      path: string;
      /** The raw query string, without the `?`. */
      query?: string;
      headers?: Record<string, string>;
      body?: string;
    }
  /** Someone watches the session until `until` (epoch ms): its deltas come up until then. */
  | { t: 'watch'; sessionId: string; until: number }
  /** "Send this block so far." */
  | { t: 'block'; sessionId: string; blockId: string }
  /** Every event of `epoch` up to `seq` is stored. */
  | { t: 'journal-ack'; sessionId: string; epoch: number; seq: number }
  /** A proven successor owns the thread. Stop this replay without advancing the ACK. */
  | { t: 'journal-retired'; sessionId: string; epoch: number; lastSeq: number; unstoredTail: number }
  /** The only frame that moves a session's epoch on a host: `tail` is every stored event `startSeq..lastSeq`. Before any other frame carrying that epoch. */
  | { t: 'epoch'; sessionId: string; epoch: number; startSeq: number; lastSeq: number; tail: JournalEvent9[] }
  | { t: 'access'; access: SessionAccess9 }
  | { t: 'revoked'; keyId: string }
  /** The CI queue's requests to oc-ci, each answered by one `ci-result` of its `id`. With `reject`, the job fails with that reason before its first step. */
  | { t: 'ci-assign'; id: string; jobId: string; size: CiSize9; jitConfig: string; reject?: string }
  | { t: 'ci-status'; id: string }
  | { t: 'ci-drain'; id: string; cancel?: boolean }
  /** Whether CI is on here. */
  | { t: 'ci-marker'; enabled: boolean }
  /** Work 224: the machine is about to sleep. Put every thread here in the thread mirror; answered by one `captured` of this `id`. */
  | { t: 'capture'; id: string };

export const UNCHANGED_TO_HOST = [
  'previews', 'previewed', 'assign', 'refresh-clones', 'token', 'secret-asked', 'connection-asked', 'model-request',
  'watch', 'block', 'journal-ack', 'journal-retired', 'epoch', 'access', 'revoked', 'ci-assign', 'ci-status', 'ci-drain', 'ci-marker', 'capture',
] as const satisfies ReadonlyArray<UnchangedToHost['t']>;

export type GatewayToHost9 =
  /** The last frame before either side speaks 9 to the other. A host whose hello said 9 takes no other number. */
  | {
      t: 'welcome';
      protocol: 9;
      credentials: HostCredentials9;
      people: Home9[];
      models: ModelRoutes9;
      /** Absent: no change. */
      definition?: WorkspaceDefinition9;
      /** Work 224: the organization this host's machine belongs to, when its host id is not the organization's (an extra machine, `mc_…`). Absent: the host id is the organization. */
      org?: string;
      /** For the telemetry collector, renewed on every hello. Absent: keep the current one. */
      telemetryCredential?: string;
      telemetryUrl?: string;
      /** Absent: the tunnel is not provisioned yet. */
      preview?: PreviewConfig9;
      /** The relay's edge key (base64url, 32 bytes). Absent: the wire is off here. */
      wire?: { key: string };
    }
  | { t: 'people'; people: Home9[] }
  /** Replaces the welcome's, both whole. */
  | { t: 'credentials'; credentials: HostCredentials9; models: ModelRoutes9 }
  /**
   * `secretsRev`, here and on `start` and `api`: which state of the secrets the set is. It only grows, and an older set
   * is never applied over a newer one. Absent (a gateway of before 2026-12-29): sets apply in the order they arrive.
   */
  | { t: 'secrets'; sessionId: string; secrets: SessionSecret9[]; secretsRev?: number }
  | { t: 'connection-granted'; sessionId: string; service: string }
  | { t: 'model'; sessionId: string; model: ModelRoute9 }
  /** Have a runner up with no input. The role is the spec's. Answered by `started`. */
  | {
      t: 'start';
      id: string;
      session: SessionSpec9;
      /** Absent: it runs as a person. */
      bot?: PublishedBot9;
      epoch: number;
      lastSeq: number;
      secrets?: SessionSecret9[];
      secretsRev?: number;
      model?: ModelRoute9;
    }
  /** One operation of the session API, named by its method. Answered by `api-result`. */
  | {
      t: 'api';
      id: string;
      sessionId: string;
      method: string;
      /** The session API's, as any caller may write it: nothing in it is trusted as the gateway's word. */
      params: unknown;
      /** The gateway's word on it, an `ApiInput9` (input.ts). The host hands it to the runner as given, and the runner checks it. */
      input?: unknown;
      attachments?: Attachment9[];
      actor: Actor9;
      /** The idempotency scope: the caller. */
      member: string;
      idempotencyKey?: string;
      requestId?: string;
      /** For a host that may not know the session. `session.sessionId` is `sessionId`. */
      session?: SessionSpec9;
      /** With `session` only. Absent beside it: it runs as a person. */
      bot?: PublishedBot9;
      epoch?: number;
      lastSeq?: number;
      secrets?: SessionSecret9[];
      secretsRev?: number;
      model?: ModelRoute9;
      /** The surface the message came from, for the journal. */
      surfaceId?: string;
    }
  /** `delivery-handover`: write nothing new under `generation` and say when what is under way is settled. Answered by `delivery-drained`, more than once until it is. */
  | { t: 'delivery-drain'; id: string; sessionId: string; generation: number; surfaceId?: string }
  /** `previews`: every block open now, on a subscribe or a resume. The host answers from what it holds, with `open-blocks-result`. `block` still asks for one by id. */
  | { t: 'open-blocks'; id: string; sessionId: string }
  /** Answers `preview-cleanup`. `kept`: the name is another registration's, or nothing proves it is this one's; the host stops asking on every answer but an `error`. */
  | { t: 'preview-cleaned'; id: string; outcome?: 'released' | 'gone' | 'kept'; error?: string }
  | UnchangedToHost;

// ---------------------------------------------------------------- host → gateway

/**
 * What a hello of any protocol says in the same place, for good: enough to choose how to read the rest, or to refuse
 * the host without reading it. `protocol` is an integer.
 */
export interface HelloHead {
  t: 'hello';
  protocol: number;
  hostId: string;
  version: string;
}

/** The same in 9 as before it. */
export type UnchangedToGateway =
  | { t: 'workspace'; status: unknown }
  /** The data volume's size and free space, every 5 minutes. */
  | { t: 'disk'; totalBytes: number; freeBytes: number }
  /** `error`: the proxy's own code, `proxy_unavailable`, or `timeout` when the host gave up waiting. */
  | { t: 'model-response'; id: string; status?: number; headers?: Record<string, string>; body?: string; error?: string }
  | { t: 'started'; id: string; sessionId: string; status: 'starting' | 'running' | 'waiting' | 'idle' | 'suspended'; error?: ApiError9 }
  | { t: 'api-result'; id: string; result?: unknown; error?: ApiError9 }
  /** The next events under `epoch`, in seq order, at least once. */
  | { t: 'journal'; sessionId: string; epoch: number; events: JournalEvent9[] }
  /** The latest of a session's running subagents, at most once a second. Never journaled. */
  | { t: 'subagent-progress'; sessionId: string; epoch: number; progress: Array<{ subagentId: string; activity: string | null; toolCalls: number; tokens: number }> }
  /** `code`: oc-ci's refusal (`full`, `duplicate`, `draining`, …), or `unavailable` when it is not reachable. */
  | { t: 'ci-result'; id: string; ok: boolean; code?: string; error?: string; index?: number; status?: CiStatus9; drained?: boolean }
  /** Answers `capture`: `not`, why each thread that is not in the thread mirror as it is now is not; empty when all are. */
  | { t: 'captured'; id: string; not: string[] };

export const UNCHANGED_TO_GATEWAY = [
  'workspace', 'disk', 'model-response', 'started', 'api-result', 'journal', 'subagent-progress', 'ci-result', 'captured',
] as const satisfies ReadonlyArray<UnchangedToGateway['t']>;

export type HostToGateway9 =
  | (HelloHead & {
      protocol: 9;
      sessions: SessionReport9[];
      journals?: JournalReport9[];
      profiles?: ModelProfile9[];
      /** FEATURES_9, and what 6 to 8 name here already. */
      features?: string[];
    })
  | { t: 'session'; report: SessionReport9 }
  /** A session checked repositories out: `owner/name` of each that is at GitHub. Answered by nothing. */
  | { t: 'checked-out'; sessionId: string; repos: string[] }
  /** `sessionId` is absent when a helper several sessions share asks; `bot` names the published bot whose folder it works in. `history` is a storage path of its own, never made from the id. */
  | { t: 'token'; id: string; sessionId?: string; bot?: string; repos?: string[]; history?: string; kind?: TokenKind9 }
  /** Register a port's public URL (`name`: one DNS label, else one is made), or release a name. */
  | { t: 'preview'; id: string; sessionId: string; req: { port: number; name?: string } }
  | { t: 'unpreview'; id: string; sessionId: string; req: { name: string } }
  /**
   * The host's own: a removed sandbox's name, owed since. `registered` is what the host knows of whose it was: the
   * name is released only from that registration, as another session may have it by now.
   */
  | { t: 'preview-cleanup'; id: string; name: string; registered: { sessionId: string } | { runnerKey: string } | { port: number } | null }
  /** These two only from a session delivered to Slack. In `plain` they are asks in the journal, and in 10 always. */
  | { t: 'secret-request'; id: string; sessionId: string; req: SecretRequest9 }
  | { t: 'connection-request'; id: string; sessionId: string; req: { service: string; reason: string } }
  | { t: 'out-of-credits'; sessionId: string }
  | { t: 'model-bound'; sessionId: string; mode: 'profile' | 'refuse'; profile?: string; key?: string }
  | ({ t: 'model-observed' } & ModelObserved9)
  | { t: 'model-denied'; sessionId: string; model: string; fallbackTo: string }
  /** All under one `epoch`, the one their writer had. */
  | { t: 'delta'; sessionId: string; epoch: number; deltas: Delta9[] }
  | ({ t: 'delivery-drained'; id: string; sessionId: string; generation: number; surfaceId?: string } & DrainState)
  | { t: 'open-blocks-result'; id: string; sessionId: string; result: { epoch: number; afterSeq: number; blocks: OpenBlock9[] } | 'unavailable' }
  | UnchangedToGateway;
