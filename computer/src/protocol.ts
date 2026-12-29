// Contracts between the three processes of the split deployment (work 045):
//
//   gateway  (the backend's Worker)     Slack HTTP, routing, tables, secrets
//     ⇅  one WebSocket per host, dialed by the host: contracts/host/frames.ts
//   host agent (VM or laptop)           forks, runner lifecycle, housekeeping
//     ⇅  one unix socket per runner, the runner listens: HostToRunner / RunnerToHost, below
//   runner   (one per active session)    the harness's turns; renders to Slack itself
//
// What all three say of a session is contracts/host/shapes.ts. Every message is one JSON object per WebSocket frame or
// per line on a unix socket. Messages that expect an answer carry an `id`; the answer is a `reply` (or `token`) with the
// same id. Unknown `t` values are ignored.
//
// This file, protocol-*.ts, ipc.ts and shapes.ts are hashed into `runnerWire` (host/release.ts): any edit, a comment
// included, stops every runner at rollout. What only the gateway and the host say belongs in frames.ts, which is not.

import type { Batch } from './telemetry/emitter.js';
import type { Home9, HostCredentials9, Owner9, SessionReport9, SessionSpec9 } from '../contracts/host/shapes.js';
import type { HostToRunnerV4, RunnerApi } from './protocol-api.js';
import type { RunnerModel, RunnerRefused } from './protocol-model.js';

export * from './protocol-api.js';
export * from './protocol-model.js';
export * from './protocol-workspace.js';

// 9 (design 029, W1): a session is its `cs_` id, in every frame that names one; the spec says apart where its files are
// (`storage`), whose it is (`owner`) and who writes its output (`delivery`). A host at 9 speaks 9 and nothing else.
export const PROTOCOL_VERSION = 9;

/** Which agent runs a session's turns (work 082). Absent: claude. */
export type HarnessName = 'claude' | 'codex';

/**
 * A session's permission mode as persisted and sent between processes: Claude
 * Code's names, kept for every harness (work 082; a harness maps its own).
 * harness/claude/ asserts they still equal the SDK's.
 */
export type PermissionMode = 'default' | 'acceptEdits' | 'bypassPermissions' | 'plan' | 'dontAsk' | 'auto';
/** A reasoning effort, as `!effort` sets it and a session persists it; each harness's `caps.effort` says which it takes (`ultra`: Codex only). */
export type EffortLevel = 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';
/** Output speed, as `!speed` sets it and a session persists it: `fast` (Claude's fast mode, Codex's priority tier) unless `standard`. */
export type Speed = 'fast' | 'standard';

// ---------------------------------------------------------------- shared shapes

/** A Slack file as the event carries it; the runner downloads it with the bot token. */
export interface SlackFile {
  id: string;
  name?: string;
  mimetype?: string;
  size?: number;
  url_private?: string;
  url_private_download?: string;
  /** The file's page in Slack (design 022 5.3): what the app links a person's file to until its copy can be read. */
  permalink?: string;
}

export type { DeliveryReport, SessionDelivery, SessionStorage, SessionRole9 as RoleSpec, SessionStatus9 as SessionStatus } from '../contracts/host/shapes.js';
/** A person's folder and how their commits are signed. */
export type Person = Home9;
export type Owner = Owner9;
/** Everything a host needs to start or resume a session's runner. */
export type SessionSpec = SessionSpec9;
/** What a runner reports; `forkPath` is for its host only. */
export type SessionReport = SessionReport9 & { forkPath?: string };

/**
 * Telemetry trace context (work 054): minted by the gateway per message and
 * carried on `deliver`; the host adds its stamps before forwarding. Optional
 * everywhere, so older hosts and runners ignore it.
 */
export interface TraceContext {
  /** trace_id, UUIDv7. */
  id: string;
  /** ms since epoch: the frontend's own time for the message (Slack ts × 1000). */
  sentAt: number;
  /** Gateway wall clock at message.received. */
  receivedAt: number;
  /** Gateway wall clock at dispatch.sent. */
  dispatchedAt?: number;
  surface: string;
  surfaceWorkspaceId: string;
  conversationId: string;
  personId: string;
  surfaceEventId?: string;
  gatewayVersion?: string;
  gatewayRegion?: string;
  gatewaySessionId?: string;
  synthetic?: boolean;
  // Added by the host before forwarding to the runner. (Hosts before calvin#49
  // also sent hostReceivedAt, runnerReadyAt, forkMs and launchMs; ignored now:
  // those are host events on the same trace, joined in SQL.)
  path?: 'warm' | 'new' | 'resume' | 'prewarmed';
}

export interface WorkspaceStatus {
  person: string;
  repos: { name: string; fetchedAt?: string; head?: string; problem?: string }[];
}

/** What a host tells its runners of the credentials it holds, and the session's model. */
export type HostCredentials = HostCredentials9 & {
  /**
   * The session's route as its runner knows it, or why there is none it can run on (work 097, C4).
   * Absent: no change (the host does not know the route yet, or the proxy is down).
   */
  model?: RunnerModel | RunnerRefused;
};

/** A session asks for a public URL to one of its ports (the `preview` tool). */
export interface PreviewRequest {
  port: number;
  /** A chosen name (one DNS label); without one the gateway generates one, or returns the port's existing name. */
  name?: string;
}

/** The gateway's answer; `unpreview` answers with `{ url: "", name, port: 0 }`. */
export interface PreviewResult {
  url: string;
  name: string;
  port: number;
}

/** What the host gives the runner: the gateway's answer and its readiness probe (host/preview-probe.ts). */
export interface PreviewToolResult extends PreviewResult {
  /** The port answered HTTP within the probe's wait. */
  listening: boolean;
  /** The one config line a framework's host check needs, when the probe met it. */
  hint?: string;
}

/** A Slack thread a session reads or posts to (work 049 L3): a permalink, or a channel id and a message ts. */
export interface ReadThreadRequest {
  url?: string;
  channel?: string;
  ts?: string;
}

export interface PostThreadRequest extends ReadThreadRequest {
  /** Slack mrkdwn; the gateway neutralizes channel-wide mentions and appends who it was posted for. */
  text: string;
}

export interface PostThreadResult {
  ts: string;
  url: string;
}

/** Where a secret applies (work 046): one session, every session of a person, every session, or every session of one published bot. */
export type SecretScope = 'session' | 'user' | 'workspace' | 'bot';

/** A secret a session gets: an environment variable, or a file whose path is in the variable. */
export interface SessionSecret {
  name: string;
  value: string;
  scope: SecretScope;
  file?: boolean;
  /** A variable (`!var`): not secret, so never redacted. Older runners redact it like a secret. */
  variable?: boolean;
}

/** A session asks its person for a secret (the request_secret tool); the gateway posts a button. */
export interface SecretRequest {
  name: string;
  /** One line: what it is for, shown with the button. */
  reason: string;
  file?: boolean;
}

/** request_connection (work 080): ask the person in the thread to grant the computer a connection. */
export interface ConnectionRequest {
  service: string;
  /** One line: what it is for, shown with the button. */
  reason: string;
}

export interface GitHubToken {
  token: string;
  /** ISO time. */
  expiresAt: string;
  /** An OpenComputer key's API URL (kind 'opencomputer', work 067). */
  apiUrl?: string;
  /** The automations or memory repository's git remote, without credentials, and its basic-auth user (kind 'automation-repo', 'memory-repo'). */
  remoteUrl?: string;
  username?: string;
  /** A thread's history object in the organization's Tigris bucket, presigned (kind 'thread-history', work 183); `token` is empty. */
  putUrl?: string;
  getUrl?: string;
}

/**
 * What a token is for: GitHub (git, gh), the OpenComputer CLI (a one-hour org
 * key), or pushing to the organization's automations repository (work 067)
 * or its memory repository (Agent Memory Repo, work 170).
 */
export type TokenKind = 'github' | 'opencomputer' | 'automation-repo' | 'memory-repo' | 'thread-mirror' | 'thread-history';

// ---------------------------------------------------------------- host ⇄ runner

/** The runner's start-up input: JSON in the RUNNER_SPEC environment variable. */
export interface RunnerSpec {
  /** The runner's own id (work 069), minted by the host: names its socket, unit and secrets directory for its life. */
  id: string;
  /** The session; absent for a spare, which gets it with `claim`. */
  session?: SessionSpec & { forkPath: string };
  /** Unix socket path the runner listens on. */
  socket: string;
  /** Work 084: the runner is the session's API writer (protocol-api.ts). */
  api?: RunnerApi;
  /** Code version (git commit) the runner was started from. */
  version: string;
}

/** A spare runner's state (work 069): a parked Claude Code waiting for a session. */
export interface SpareReport {
  id: string;
  /** Parked and claimable; false while (re)starting its Claude Code. */
  ready: boolean;
  version: string;
  /** What its harness was started for (model-key.ts `spareKind`, design C6): a session with the same kind may claim it. */
  kind?: string;
}

export type HostToRunner =
  /** Credentials refreshed (e.g. after a host reconnect). */
  | { t: 'credentials'; credentials: HostCredentials }
  /** Exit when no turn is running (idle timeout, code update, drain); `ms`: quit after it anyway (a retired runner, work 084). */
  | { t: 'exit'; ms?: number }
  | { t: 'token'; id: string; result?: GitHubToken; error?: string }
  | { t: 'previewed'; id: string; result?: PreviewToolResult; error?: string }
  /** The session's secrets, all of them: sent before a delivery and whenever they change. */
  | { t: 'secrets'; secrets: SessionSecret[] }
  | { t: 'secret-asked'; id: string; error?: string }
  | { t: 'connection-asked'; id: string; error?: string }
  /** A connection to `service` was granted to this session: its open connection ask closes with the next message. */
  | { t: 'connection-granted'; service: string }
  | { t: 'checked-out'; id: string; result?: CheckoutResult[]; error?: string }
  /** Work 183: the answer to `deps-add`; `result` is the thread's whole toolchain after the build. */
  | { t: 'deps-added'; id: string; result?: DepsResult; error?: string }
  /**
   * A spare becomes this session's runner (work 069): its fork is complete.
   * Answered by `reply`; on an error the host starts the session cold.
   */
  | { t: 'claim'; id: string; session: SessionSpec & { forkPath: string }; api?: RunnerApi }
  /** The session's owner changed (their name or email became known): commits from now on carry it. */
  | { t: 'owner'; owner: Owner }
  /** Work 103: the previews a thread's container had before it stopped; once per start of the container, after `secrets` and before the first `deliver`. */
  | { t: 'preview-ports'; ports: { port: number; name: string }[] }
  /**
   * One question whose method and body this contract does not know, so a new one stops no runner: answered by `reply` with
   * `result`. A runner that has no such method answers `ok: false`. `delivery.drain`: `{ generation }` → `DrainState` (frames.ts).
   */
  | { t: 'ask'; id: string; method: string; body: unknown }
  | HostToRunnerV4;

/** A repository checked out into a running session's fork (`checkout_repo`), cloned first if needed. */
export interface CheckoutResult {
  name: string;
  /** Fork-relative directory. */
  dir: string;
  branch: string;
  from: string;
  base: string;
  /** Set when the repository could not be checked out; the others still were. */
  error?: string;
  /** The fetch before the worktree failed; it starts from the cached default branch. */
  fetchError?: string;
}

/** A sandboxed thread's toolchain from Nix after `deps_add` (work 183). */
export interface DepsResult {
  /** Every package the thread declared, the new ones included. */
  packages: string[];
  /** False when the declaration did not reach the organization's bucket: the toolchain is on this computer only. */
  saved: boolean;
}

export type RunnerToHost =
  /**
   * `writes`: the `cs_` id of the session whose API writer this runner is now (its journal's lock held, its API socket served);
   * absent: none. Never forwarded to the gateway. A host that finds the runner running takes it back as that session's writer
   * or stops it (host/main.ts `register`); nothing secret is said here (host/runner-api.ts).
   */
  | { t: 'report'; report: SessionReport; writes?: string }
  /** Sent by a runner without a session instead of `report`; never forwarded to the gateway. */
  | { t: 'spare'; spare: SpareReport }
  | { t: 'token'; id: string; repos?: string[] }
  /** Work 074: answered by `previewed`, after the host's readiness probe for `preview`. */
  | { t: 'preview'; id: string; req: PreviewRequest }
  | { t: 'unpreview'; id: string; req: { name: string } }
  | { t: 'secret-request'; id: string; req: SecretRequest }
  | { t: 'connection-request'; id: string; req: ConnectionRequest }
  /** Check repositories (names or owner/name) out into this session's fork; answered by `checked-out`. */
  | { t: 'checkout'; id: string; repos: string[] }
  /** Work 183: nixpkgs packages added to the thread's toolchain (a sandbox only); answered by `deps-added`. */
  | { t: 'deps-add'; id: string; packages: string[] }
  /** Telemetry the runner buffered (work 054); the host re-validates and ships it. */
  | { t: 'telemetry'; batch: Batch }
  /** The model provider refused this session's turn for credits; forwarded to the gateway as `out-of-credits`. */
  | { t: 'out-of-credits' }
  /** Work 077: the subscription refused `model`; the runner switched to `fallbackTo`. Forwarded as `model-denied`. */
  | { t: 'model-denied'; model: string; fallbackTo: string }
  | { t: 'reply'; id: string; ok: boolean; result?: unknown; error?: string };

/** The `reply` error of an `action` whose clicker may not answer that prompt (work 112): the gateway answers it with S6. */
export const NOT_ASKED = 'not-asked';

// Slack button ids: action-ids.ts (p:<base64url(sessionKey)>:<promptId>:<value>).
export { decodeActionId, encodeActionId } from './action-ids.js';

// ---------------------------------------------------------------- layout on a host

/** Defaults for a host; overridable by env (SP_DATA, SP_RUN). */
export const HOST_DATA = process.env.SP_DATA ?? '/data';
export const HOST_RUN = process.env.SP_RUN ?? '/run/slack-presence';
/** Local socket where git credential helpers and the gh shim ask the host for a token. */
export const HOST_TOKEN_SOCKET = 'token.sock';
/** Each runner's own token socket, `<HOST_RUN>/tokens/<runner id>.sock` (work 080): the host knows the session from which one is asked. */
export const RUNNER_TOKEN_DIR = 'tokens';
