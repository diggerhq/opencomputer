// The gateway side of Calvin's host protocol (calvin src/protocol.ts, branch
// feat/computer-per-org; dash-cal's calvin-protocol.ts was the first
// gateway-side port). One JSON object per WebSocket frame; unknown `t`
// values are ignored by both sides, so either may be newer. Only the shapes
// this gateway sends or reads are declared here.

// Protocol 6 (tracks and threads, spec 36.3) is the one number both sides speak: a host that says
// less in `hello` is closed with 4426 and updates itself. Sessions are started with `start`
// (carrying `role`) and written to with `api` frames (carrying what the runner needs: `secrets`,
// `model`); `watch` and `block` go to the host, `delta` comes from it; model traffic goes through
// the host's model proxy by profile.
//
// Protocol 7 (work 168, CI runners) only adds the `ci-*` frames (CalvinGatewayToHostCi): the gateway
// takes a hello from CALVIN_PROTOCOL_MIN, welcomes with the lower of the host's number and its own,
// and sends the CI frames only to a host at CALVIN_CI_PROTOCOL or more.
//
// Protocol 9 (design 029) names a session by its id alone. Its frames are in computer/contracts/host/, and only the
// socket's edge reads and writes them (actors/computer/host-bridge.ts): the shapes below, 6 to 8, are what this service
// speaks inside.

import type { CalvinApiActor, CalvinApiError, CalvinDelta, CalvinJournalEvent, CalvinJournalReport } from "./api-shapes.js";
import type { CalvinGitHubToken, CalvinHostCredentials } from "./credentials.js";
import type { ModelProfile, ModelProvider, ModelRequest, ModelObserved, ModelResponse, ModelRoute, ModelUsage } from "./model.js";
import type { CalvinPerson } from "./person.js";
import type { CalvinPreviewConfig, CalvinPreviewRequest, CalvinPreviewResult } from "./previews.js";
import type { SecretRequest, SessionSecret } from "./secrets.js";
import type { CalvinApiSessionStatus, CalvinHarness, CalvinRoleSpec, CalvinSessionAccess, CalvinSessionReport, CalvinSessionSpec } from "./session.js";
import type { PublishedBot, WorkspaceDefinition } from "./workspace.js";

/**
 * The newest protocol this gateway takes, which is ahead of the hosts' while a new one is on its way: it ships here
 * first, and a host that says more is refused. test/computer-calvin-contract.test.ts holds the order against
 * computer/src/protocol.ts.
 */
export const CALVIN_PROTOCOL_VERSION = 9;
/** The oldest protocol a host may say in its hello; a host is welcomed with the number it said. */
export const CALVIN_PROTOCOL_MIN = 6;
/** The first protocol with the `ci-*` frames. */
export const CALVIN_CI_PROTOCOL = 7;
/** The first protocol whose host runs a person's actor (role `actor`, work 182): an older one would run it as a thread, with a shell. */
export const CALVIN_ACTOR_PROTOCOL = 8;
/** The first protocol whose frames are computer/contracts/host/'s. */
export const SESSION_PROTOCOL = 9;
/** The close code of a host below CALVIN_PROTOCOL_MIN: it runs its self-update at once. */
export const UPGRADE_REQUIRED = 4426;
/** The close code of a host above CALVIN_PROTOCOL_VERSION: this gateway is the old one, and an update would not help the host. It dials again. */
export const GATEWAY_TOO_OLD = 4012;

export type CalvinGatewayToHost =
  | {
      t: "welcome";
      protocol: number;
      credentials: CalvinHostCredentials;
      people: CalvinPerson[];
      definition?: WorkspaceDefinition;
      /** Work 224: the organization this host's machine belongs to, when its host id is not the organization's (an extra machine, `mc_…`). Absent: the host id is the organization. */
      org?: string;
      /** Work 054: a signed credential for the telemetry collector, renewed on every hello. Absent: keep the current one. */
      telemetryCredential?: string;
      /** The collector base URL, with the credential; for hosts whose host.env has none. */
      telemetryUrl?: string;
      /** Work 074: this computer's previews. Absent: its tunnel is not provisioned yet; keep cloudflared stopped. */
      preview?: CalvinPreviewConfig;
      /** Work 084: the relay's edge key. Absent: the wire is off on this computer. */
      wire?: CalvinWireConfig;
      /** The route of a session whose own delivery carries none, by harness. */
      models?: Partial<Record<CalvinHarness, ModelRoute>>;
    }
  /** Work 074: the previews config changed (tunnel provisioned, a port registered or released). Sent before the `previewed` it causes. */
  | { t: "previews"; preview: CalvinPreviewConfig }
  | { t: "people"; people: CalvinPerson[] }
  /** `models` replaces the whole map of the `welcome`. */
  | { t: "credentials"; credentials: CalvinHostCredentials; models?: Partial<Record<CalvinHarness, ModelRoute>> }
  /** `secretsRev`: which state of the secrets it is (computer/contracts/host/frames.ts), here and on `start` and `api`. */
  | { t: "secrets"; sessionKey: string; secrets: SessionSecret[]; secretsRev?: number }
  /** Work 080: a connection was granted to a session from the app; its runner closes the matching connection ask. */
  | { t: "connection-granted"; sessionKey: string; service: string }
  /**
   * Work 184: someone is typing a new thread's first message; the host fetches the clones of `person` (a person's
   * `dir`) so the thread's start need not. A hint: a host that does not know it ignores it, and nothing answers.
   */
  | { t: "refresh-clones"; person: string }
  /** Work 077: a live session's model route changed. The host ignores sessions it does not run. */
  | { t: "model"; sessionKey: string; model: ModelRoute }
  /**
   * Work 077: check a Claude setup token through the host's model proxy; answered by `probed`.
   * Work 082 adds `provider` and `accountId` (absent: anthropic); blue does not probe chatgpt yet.
   */
  | { t: "probe"; id: string; token: string; provider?: ModelProvider; accountId?: string }
  | { t: "token"; id: string; result?: CalvinGitHubToken; error?: string }
  /** Work 074: answers `preview` and `unpreview`; `error` is a sentence for the model. */
  | { t: "previewed"; id: string; result?: CalvinPreviewResult; error?: string }
  | { t: "secret-asked"; id: string; error?: string }
  /** Work 080: answers `connection-request` once the button is posted. */
  | { t: "connection-asked"; id: string; error?: string }
  /**
   * Warm pool (work 052): a pool computer was claimed by an organization.
   * The host persists the new identity (organization id, host token, the
   * organization's gateway URL) and reconnects with it; its next `hello`
   * arrives at the organization's object.
   */
  | { t: "assign"; organizationId: string; hostToken: string; gatewayUrl: string }
  /** Work 224: the machine is about to sleep; the host puts every thread in the thread mirror and answers `captured`. Only to a host with the `capture` feature. */
  | { t: "capture"; id: string }
  | CalvinGatewayToHostV4
  | CalvinGatewayToHostV5
  | CalvinGatewayToHostCi;

export type CalvinHostToGateway =
  /** `features`: what this host can do; `model-proxy` (work 077) means subscription routes may go to it. */
  /** `journals` (work 084): every session journal on the host's disk, so the gateway sends `epoch` for the ones it is ahead on. */
  /** `profiles` (work 097): the model proxy's, while the host is connected to it; a change re-sends the hello. */
  | {
      t: "hello";
      protocol: number;
      hostId: string;
      version: string;
      sessions: CalvinSessionReport[];
      features?: string[];
      journals?: CalvinJournalReport[];
      profiles?: ModelProfile[];
    }
  | { t: "session"; report: CalvinSessionReport }
  /** Work 224: answers `capture`. `not`: each thread that is not in the thread mirror, and why; empty when all are. */
  | { t: "captured"; id: string; not: string[] }
  | { t: "workspace"; status: unknown }
  /** `/data`'s size and free space, every 5 minutes (work 071): the disk grows near capacity (disk-growth.ts). */
  | { t: "disk"; totalBytes: number; freeBytes: number }
  /**
   * `kind` "opencomputer" asks for a one-hour OpenComputer key, "automation-repo"
   * for a one-hour push credential to the organization's automations
   * repository (work 067), "memory-repo" for one to its memory repository
   * (work 170), "thread-mirror" for one to the organization's private mirror
   * of the one repository `repos` names (work 183), "thread-history" for
   * presigned URLs of one object of a thread's history, `history` =
   * `<person>/<thread>/<name>`, in the organization's Tigris bucket (work 183);
   * GitHub otherwise.
   */
  | {
      t: "token";
      id: string;
      sessionKey?: string;
      /** The published bot whose folder the token is for, where no one session asks. */
      bot?: string;
      repos?: string[];
      history?: string;
      kind?: "github" | "opencomputer" | "automation-repo" | "memory-repo" | "thread-mirror" | "thread-history";
    }
  /** Work 074: register a port's public URL (`preview` tool), or release a name (`unpreview`). */
  | { t: "preview"; id: string; from: string; req: CalvinPreviewRequest }
  | { t: "unpreview"; id: string; from: string; req: { name: string } }
  | { t: "secret-request"; id: string; from: string; req: SecretRequest }
  /** Work 080: request_connection, a "Grant …" button in the session's thread. */
  | { t: "connection-request"; id: string; from: string; req: { service: string; reason: string } }
  /** The model provider refused session `sessionKey`'s turn for credits (a 402). */
  | { t: "out-of-credits"; sessionKey: string }
  /** Work 077: the model proxy's answers and reports, relayed by the host. */
  | { t: "probed"; id: string; result?: { status: number; usage?: ModelUsage }; error?: string }
  /** Protocol 4: `subscription` or `managed`, with `fingerprint`. Protocol 5: `profile`, with `profile` and `key`. `refuse` in both. */
  | { t: "model-bound"; sessionKey: string; mode: "subscription" | "managed" | "profile" | "refuse"; fingerprint?: string; profile?: string; key?: string }
  | {
      t: "model-health";
      sessionKey: string;
      fingerprint: string;
      /** Work 082: whose upstream answered (absent: anthropic). For chatgpt, `unauthorized` asks blue for a refresh. */
      provider?: ModelProvider;
      status: "ok" | "limited" | "unauthorized" | "error";
      /** Epoch ms. */
      limitedUntil?: number;
      errorClass?: string;
      usage?: ModelUsage;
    }
  | { t: "model-denied"; sessionKey: string; model: string; fallbackTo: string }
  | CalvinHostToGatewayV4
  | CalvinHostToGatewayV5
  | CalvinHostToGatewayCi;

export interface CalvinWireConfig {
  /** base64url, 32 bytes: verifies X-Wire-Auth. Today the previews key. */
  key: string;
}

/** One attachment of a turn's message (work 126): the metadata Org reserved; the bytes are at the signed URL `GET …/attachments/{id}/url` answers. */
export interface CalvinApiAttachment {
  id: string;
  name: string;
  mimetype: string;
  bytes: number;
}

/** One of a session's surfaces (design 022 3.1), as the API's `SessionSurface`: the runner's `ApiSurface`. */
export interface CalvinApiSurface {
  id: string;
  kind: string;
  link: { slack: { team: string; channel: string; ts: string } | null; client: string | null };
  since: string;
}

export type CalvinGatewayToHostV4 =
  /** Claim and fork for `session` with no input; answered by `started`. */
  | {
      t: "start";
      id: string;
      session: CalvinSessionSpec;
      /** Set for every session beneath a published bot, whose spec's owner is the bot. Only to a host that names `published-bots`. */
      bot?: PublishedBot;
      role?: CalvinRoleSpec | null;
      epoch: number;
      lastSeq: number;
      credentials?: CalvinHostCredentials;
      secrets?: SessionSecret[];
      secretsRev?: number;
      model?: ModelRoute;
    }
  /** An HTTP route's operation, named by its WebSocket method; answered by `api-result` (15 s here). */
  | {
      t: "api";
      id: string;
      sessionId: string;
      method: string;
      params: unknown;
      /** A turn's attachments (work 126): what the message carries, beside `params` (the runner takes an unknown param as an error). */
      attachments?: CalvinApiAttachment[];
      actor: CalvinApiActor;
      member: string;
      idempotencyKey?: string;
      requestId?: string;
      session?: CalvinSessionSpec;
      /** With `session`, as in `start`. */
      bot?: PublishedBot;
      epoch?: number;
      lastSeq?: number;
      credentials?: CalvinHostCredentials;
      secrets?: SessionSecret[];
      secretsRev?: number;
      model?: ModelRoute;
      /** Design 022 3.1: the surface the message came from; absent when none did (the runner writes null). */
      surfaceId?: string;
      /** Design 022 3.1: the session's surfaces, as Org last gave them. */
      surfaces?: CalvinApiSurface[];
      /** Passes to a Slack message's files, by file id (slack-api/file-pass.ts): the bridge's, which puts them in `input`. No host reads this. */
      filePasses?: Record<string, string>;
    }
  /** Protocol 6: someone watches the session until `until` (ms): its deltas come up as `delta` frames until then. */
  | { t: "watch"; sessionId: string; until: number }
  /** Protocol 6: "send this block so far". */
  | { t: "block"; sessionId: string; blockId: string }
  /** The SessionLog stored every event of `epoch` up to `seq`. */
  | { t: "journal-ack"; sessionId: string; epoch: number; seq: number }
  /** A proven successor owns the thread. Stop this replay without advancing the ACK. */
  | { t: "journal-retired"; sessionId: string; epoch: number; lastSeq: number; unstoredTail: number }
  /**
   * The only frame that moves a session's epoch on a host (recovery-fix.md): the log is at `epoch`,
   * begun at `startSeq`; `tail` is every stored event `startSeq..lastSeq`, verbatim (≤ 1000). Sent
   * after a recovery, after `hello` for each listed journal the log is ahead of, and on a
   * `stale_epoch` batch (≤ once per session per 5 s). Before any other frame carrying that epoch.
   */
  | { t: "epoch"; sessionId: string; epoch: number; startSeq: number; lastSeq: number; tail: CalvinJournalEvent[] }
  | { t: "access"; access: CalvinSessionAccess }
  | { t: "revoked"; keyId: string };

export type CalvinHostToGatewayV4 =
  | { t: "started"; id: string; sessionId: string; status: CalvinApiSessionStatus; error?: CalvinApiError }
  | { t: "api-result"; id: string; result?: unknown; error?: CalvinApiError }
  /** A session checked repositories out: `owner/name` of each that is at GitHub. Answered by nothing. */
  | { t: "checked-out"; sessionId: string; repos: string[] }
  /** The mirror: the next events of `sessionId` under `epoch`, in seq order, at least once. */
  | { t: "journal"; sessionId: string; epoch: number; events: CalvinJournalEvent[] }
  /**
   * Blue's proposal (subagents.md; requests-calvin.md): the latest `subagent.progress` values of a
   * session's running subagents, folded by the host, at most once a second per session. Never
   * journaled; the SessionLog merges them into reads. A host that never sends it leaves reads at
   * the started/ended values.
   */
  | { t: "subagent-progress"; sessionId: string; epoch: number; progress: Array<{ subagentId: string; activity: string | null; toolCalls: number; tokens: number }> }
  /**
   * A send the host's writer queued for a session the host has no spec of (none came since it booted):
   * answered with `start`, as for a session created without a message. Ignored for an unknown session.
   */
  | { t: "wake"; sessionId: string }
  /** Protocol 6: a watched session's deltas, in order. Never acknowledged, never stored. */
  | { t: "delta"; sessionId: string; epoch: number; deltas: CalvinDelta[] };

export type CalvinGatewayToHostV5 = { t: "model-request" } & ModelRequest;

export type CalvinHostToGatewayV5 = ({ t: "model-observed" } & ModelObserved) | ({ t: "model-response" } & ModelResponse);

/** A CI job's runner size (calvin src/ci-protocol.ts `CiSize`): vCPU x GiB. */
export type CalvinCiSize = "2x8" | "4x16" | "8x32";

/** oc-ci's status (calvin `CiStatus`); only the fields the router reads are declared. */
export interface CalvinCiStatus {
  ready?: boolean;
  draining?: boolean;
  slots?: number;
  freeSlots?: number;
  reason?: string;
  sizes?: CalvinCiSize[];
  [k: string]: unknown;
}

/** Protocol 7 (work 168): the CI queue's requests to oc-ci on the host, each answered by one `ci-result` of its `id`. */
export type CalvinGatewayToHostCi =
  /** With `reject`, the job fails with that reason before its first step (a reject clone, no slot). */
  | { t: "ci-assign"; id: string; jobId: string; size: CalvinCiSize; jitConfig: string; reject?: string }
  | { t: "ci-status"; id: string }
  | { t: "ci-drain"; id: string; cancel?: boolean }
  /** Whether CI is on here (Max and `settings.ci.enabled`); the host's root sets or removes the marker. */
  | { t: "ci-marker"; enabled: boolean };

export type CalvinHostToGatewayCi = {
  t: "ci-result";
  id: string;
  ok: boolean;
  /** oc-ci's refusal (`full`, `duplicate`, `draining`, …), or `unavailable` when it is not reachable. */
  code?: string;
  error?: string;
  index?: number;
  status?: CalvinCiStatus;
  drained?: boolean;
};
