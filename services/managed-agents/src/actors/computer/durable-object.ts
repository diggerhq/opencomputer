// ComputerDurableObject (work 052): one per organization (named by its
// accountId), holding everything about the organization's computer:
//
//   - the computer row and its lifecycle (lifecycle.ts), parking (parking.ts)
//   - the host WebSocket (hibernatable), Calvin's protocol (host-protocol/frames.ts)
//   - the dispatch queue, sessions and people
//   - session secrets (secrets-store.ts), and the linked Slack workspace's bot token
//   - the Slack event queue: dedup, conversations, owner, acknowledge
//
// Ported from dash-cal's MachineBrokerDurableObject and
// SlackWorkspaceDurableObject, merged: here an organization has exactly one
// Slack workspace and one computer, so they share one object.
//
// The same class, named `computer-slack-team:<teamId>`, is the routing record
// that says which organization a Slack workspace is linked to; those objects
// only use `claimTeam`, `teamAccount` and `releaseTeam`. When another
// organization tries to link a workspace that is already linked, the callback
// asks the holder's object (`notifyJoinRequest`) to DM both people with the
// holder's bot token, which never leaves that object. Likewise, named
// `computer-connect-codes:<x>`, it routes a connect code's hash to its
// organization (connect-codes.ts); those only use the connect code index.
//
// Warm pool (pool.ts): objects named `pool-<random>` are pool computers (a
// lifecycle and a host socket, no Slack, never parked), and the object named
// `computer-pool` keeps the slot table. Reusing this class for both avoids a
// new Durable Object class and its migration; each role only touches its own
// tables and methods, and the dashboard and host routes refuse those names
// as organizations.
//
// Claim, step by step (ensureComputer → claimFromPool), and its latency:
//   1. the organization has no computer row and the pool is configured;
//   2. `computer-pool` picks a warm slot and marks it claiming (synchronous,
//      so atomic), then asks the slot's object to release it: that object
//      checks its host is connected and marks its row `transferred`, after
//      which it never parks, wakes or deletes the computer (two RPC hops);
//   3. this object writes its row `ready` on the slot's prefix, size and
//      disks (`adopt`; local SQL), with the tags still to move;
//   4. the slot's object sends its connected host `assign` with this
//      organization's host token and URL (one RPC hop, one frame); the
//      dashboard answer goes out here, a few tens of milliseconds in;
//   5. the host persists its new identity and reconnects here: `hello`
//      (seconds), and queued messages flow;
//   6. the lifecycle alarm moves the resources' tags from `pool` to the
//      organization (platform → ARM, a few seconds, off the answer's path).
// No hello as the organization within ASSIGN_ACK_MS is logged
// (`computer.pool_assign_unacknowledged`) and the computer shows
// `connected: false`; there is no rollback. If the host reconnects as the
// pool computer instead (it lost the assign), that object sends it again.
//
// Billing (work 052, "same as agent runtime which serverless agents perform"):
//   - a session's working time is billed as `agent_runtime`, like a
//     serverless agent session's (billing.ts);
//   - a session's turn passes the autonomous sessions' credit admission
//     before the computer is woken or the turn delivered (admission.ts); a
//     refusal, and the warning before it, are owed to Slack (`billing`);
//   - Claude Code spends the organization's managed model key, metered as
//     `model_spend` (model-key.ts).
//
// One alarm serves several purposes (lifecycle polling, the Slack queue, the
// idle check, runtime billing); the `alarms` table keeps when each is due.
// For the Slack queue it is the fallback: an accept drains the queue inline
// (work 068 §3), and the alarm runs it first, before any other purpose.

import { threadHistoryUrls, type ThreadHistoryEnv } from "../../edge/thread-history.js";
import { isSessionId, memberId, workOsUserOf } from "../../ids/session-ids.js";
import type { AccessCarry, AccountStub, BotRepository, CiAnswer, CiAsk, CiReadiness, ComputerRpc, ConnectionToAsk, PutBotGrant, RepositoryRights, SlackCarry, SlackModalReply, StartSpec, TokenOut } from "./contract.js";
import { actorRefusal, closeOldHosts, ComputerCiLink, socketProtocol, staleProtocol, standing, welcomed, HOST_AGAIN } from "./ci-link.js";
import { SlackToken } from "./slack-token.js";
import { asSlackHasIt, botRefusal, type BridgeRows, decode, deliveryRefusal, encode, subjectBlocked } from "./host-bridge.js";
import type { OrgCiSettings, OrgMachine } from "../org/contract.js";
import type { SessionSurface } from "../../api-objects/objects.js";
import type { BillingNotice, SlackRpc } from "../slack/contract.js";
import { type Access, type Principal, byOf } from "../../auth/principal.js";
import type { Subject } from "../../auth/subject.js";
import { type Dead, OWED_PURPOSE, owed } from "../../durable/outbox.js";
import { alarms } from "../../durable/alarms.js";
import { claimColumns, claimDue, done, failed, nextAlarm, setAlarmRow } from "./alarm-claims.js";
import { migrate } from "../../durable/migrations.js";
import { type Sql, sqlOf } from "../../durable/sql.js";
import { turnIdFor } from "../../ids/slack-ids.js";
import { surfaceIdFor } from "../../ids/surface-ids.js";
import { claimThreadWriter } from "../thread-writer/contract.js";
import { computerOf, liveOf, logOf, orgOf, slackOf, threadWriterOf } from "../addresses.js";
import { DurableObject } from "cloudflare:workers";

import type { GitHubTokenMint, MintedRepository } from "../../protocol.js";
import type { ComputerGrantAudience } from "../../edge/computer-grants.js";
import { AGENT_GITHUB_PERMISSIONS, revokeInstallationToken } from "../../edge/github.js";
import { type BillingWarning, type DeliveryAdmission, admitDelivery, outOfCreditsReason, refusal } from "./admission.js";
import { ComputerRuntimeBilling } from "./machine/billing.js";
import { PlatformComputerCloud } from "./machine/cloud.js";
import {
  type ComputerEdgeEnv,
  ComputersNotConfigured,
  DEFAULT_WIRE_TUNNEL_DOMAIN,
  type PublicComputer,
  defaultDiskGiB,
  gatewayUrl,
  maxDiskGiB,
  missingEdgeConfig,
  selfManagedVms,
  publicOrigin,
  sizeFor,
  sizes,
  zones,
} from "./config.js";
import { sizeShape } from "./machine/placement.js";
import { DEFAULT_HARNESS, computerHarnesses, helloProfiles, profileHarnesses } from "./held-for-org/model-access/harnesses.js";
import { type SealPurpose, seal, unseal } from "../../crypto/seal.js";
import { type DiskReport, diskDecision } from "./machine/disk-growth.js";
import { filePasses } from "../../slack-api/file-pass.js";
import { LOOKUP_FAILED_TEXT, driversCommandText } from "../../slack-api/threads.js";
import { botWorkspaceRepos, selectBotTokenTarget, selectTokenTarget, workspaceDefinition } from "./held-for-org/github.js";
import { BotGrants } from "./held-for-org/bot-grants.js";
import { BotRepositories } from "./held-for-org/bot-repositories.js";
import { botPermissions, BotTokens } from "./held-for-org/bot-tokens.js";
import { PublishedBots } from "./held-for-org/published-bots.js";
import { type DefinitionTiming, GitHubReach } from "./held-for-org/github-reach.js";
import { hostToken } from "./host-link/host-token.js";
import { type AdoptedComputer, ComputerLifecycle, type ComputerState, type LifecycleReply } from "./machine/lifecycle.js";
import { CHATGPT_PROFILE, MANAGED_MODEL_PROVIDER, OPENAI_KEY_PROFILE, type ModelCredentials, BOT_FREE_PLAN_REFUSAL, BOT_PLAN_ENDED_REFUSAL, freePlanRefusal, managedModelRoute, orgClaudeRoute, orgCodexRoute, requestManagedModelKey } from "./held-for-org/model-access/model-key.js";
import { apiSubscriptionOwner, linkedSlackUser, memberSubscription, botOwnersRoute, harnessOf, routeApiSession, routeBotSession, servingSeat, type RoutedApiSession } from "./held-for-org/model-access/api-session-route.js";
import { AppConnections, type ConnectionsApiOp, grantOwnerIds, isConnectionsApiOp } from "./held-for-org/app-connections.js";
import {
  ORG_KEY_PROVIDERS,
  ORG_MODEL_KEY_ERRORS,
  type OrgFallbackKind,
  type OrgFallbackView,
  type OrgFallbacksView,
  type OrgKeyProvider,
  type OrgModelKeysView,
  routeCredential,
} from "./held-for-org/model-access/org-model-key.js";
import { type FallbackChange, type OrgFallbackRefusal, OrgFallbacks } from "./held-for-org/model-access/org-fallbacks.js";
import { verifyFallback } from "./held-for-org/model-access/verify-fallback.js";
import { mintOpenComputerKey } from "./held-for-org/keys/opencomputer-key.js";
import {
  type AutomationRepositoryCredential,
  type AutomationRepositoryEnv,
  automationRepositoryCredential,
} from "../../edge/automation-repository.js";
import { memoryRepositoryCredential, threadMirrorCredential } from "../../edge/memory-repository.js";
import { codeStorageConfigurationFromEnv } from "../../edge/template-service.js";
import { asleep, MACHINE_MINUTES_EVERY_MS, minutesDue, type AwakePeriod } from "./machine/minutes.js";
import { CAPTURE_RETRY_MS, daysUnpaid, extraParking, idleParkMs, parkingDecision, unpaidStage, unpaidWarning, unpaidWarningGiven } from "./machine/parking.js";
import { type ComputerPlan, type ResolvedPlan, type UsagePlan, resolvePlan, sizeTier } from "./machine/plan.js";
import { EXTRA_MACHINE_HEADER, POOL_OBJECT, isExtraMachine, isPoolId } from "../../ids/computer-names.js";
import { besideHosts } from "../../deployment-region.js";
import { ComputerPool, type PoolClaim, type PoolProbeResult, type PoolSlot, type PoolSlotStatus, SLOT_PROBE_TIMEOUT_MS, poolSize } from "../computer-pool/pool.js";
import { ComputerPreviews } from "./previews.js";
import { type MachineNow } from "./machine/spread.js";
import { workspaceFile } from "./workspace-file.js";
import { ComputerKeys, type SyncedKey } from "./held-for-org/keys/keys.js";
import { type Ahead, type ApiRow, ComputerSessionsApi, START_LASTS_MS } from "./session-drain.js";
import type { ApiOp, ApiReply, ApiRequest, SessionComputerOp } from "./contract.js";
import type { PreviewComputerState } from "../../previews/worker.js";
import type { CalvinGitHubToken } from "../../host-protocol/credentials.js";
import {
  CALVIN_PROTOCOL_MIN,
  CALVIN_PROTOCOL_VERSION,
  GATEWAY_TOO_OLD,
  SESSION_PROTOCOL,
  UPGRADE_REQUIRED,
  type CalvinGatewayToHost,
  type CalvinHostToGateway,
} from "../../host-protocol/frames.js";
import type { GatewayToHost9, HelloHead, HostToGateway9 } from "../../../../../computer/contracts/host/frames.js";
import type { ModelProfile, ModelRoute } from "../../host-protocol/model.js";
import { type CalvinPerson, personFor } from "../../host-protocol/person.js";
import type { CalvinPreviewConfig } from "../../host-protocol/previews.js";
import type { SecretRequest } from "../../host-protocol/secrets.js";
import { parseSessionKey } from "../../host-protocol/session-key.js";
import type { CalvinMode, CalvinSessionReport, CalvinHarness, CalvinSessionSpec } from "../../host-protocol/session.js";
import type { WorkspaceDefinition } from "../../host-protocol/workspace.js";
import { type SubmittedView, parseSecretCommand } from "./held-for-org/secrets/secrets.js";
import { parseVariableCommand } from "./held-for-org/secrets/variables.js";
import { type SecretsApiOp, SecretsStore, inOrder } from "./held-for-org/secrets/secrets-store.js";
import { ConnectionLinks } from "./held-for-org/connection-links.js";
import {
  CONNECTION_VIEW,
  REVOKE_PREFIX,
  ComputerConnections,
  type ConnectionRequest,
  type GrantScope,
  type LinkView,
  type SlackConnect,
} from "./held-for-org/connections.js";
import {
  AGENT_ERRORS,
  type AgentChoice,
  type AgentView,
  CODEX_CONNECT_ACTION,
  CODEX_DISCONNECT_ACTION,
  CONNECT_ACTION,
  type CodexConnectResult,
  type ConnectCodePurpose,
  type ConnectResult,
  DISCONNECT_ACTION,
  MODEL_VIEW,
  MODEL_VIEW_CODEX,
  type MintResult,
  type ModelAccess,
  type ModelSession,
  type ModelSubmittedView,
  type ProbeOutcome,
  type RedeemInput,
  type RedeemResult,
  type RouteReason,
  WEB_OWNER_PREFIX,
  parseClaudeCommand,
  parseCodexCommand,
  parseLinkCommand,
} from "./held-for-org/model-access/model-access.js";
import { createModelAccess } from "./held-for-org/model-access/model-access-impl.js";
import { ConnectCodeIndex, connectCodeIndexName } from "../connect-codes/codes.js";
import { type ApiSurface, ApiTelemetry, surfaceOfSession, surfaceOfSpec } from "./telemetry/api.js";
import { TelemetryBatch } from "../../telemetry/batch.js";
import { ComputerTelemetry, entryTag, type HostAttachment } from "./telemetry/computer.js";
import type { GatewayTelemetry } from "../../telemetry/gateway.js";
import { type SlackInteraction, type SlackMessageJob, type SlackResult, slackThreadUrl } from "../../slack-api/web-api.js";

export interface ComputerSession {
  key: string;
  title: string;
  channelId: string;
  threadTs: string;
  ownerSlackUserId: string | null;
  status: "starting" | "busy" | "idle" | "ended" | "error";
  updatedAt: string;
  slackUrl: string | null;
}

export interface ComputerOverview {
  computer: PublicComputer | null;
  /** botUserId: the app's bot user in the workspace, so the dashboard can open a DM with it. */
  slack: { installed: boolean; teamId?: string; teamName?: string; botUserId?: string };
  plan: ComputerPlan;
  /** The asking dashboard user's agent (work 081); only when the caller named one. */
  agent?: AgentView;
}

export interface SlackLink {
  teamId: string;
  teamName: string;
  botUserId: string;
  botToken: string;
  /** The Slack user who approved the install (oauth.v2.access `authed_user.id`), when Slack said. */
  installerUserId?: string;
  /** The dashboard user who started the install (its nonce): linked to `installerUserId` (work 081). */
  dashboardUserId?: string;
}

/** An organization's computer for an operator (edge /internal/computer/status and wake, work 092); times are ISO. */
export interface OperatorComputerStatus {
  accountId: string;
  /** The lifecycle's own state (`parked`, `waking`, `ready`, …), not the dashboard's. */
  state: ComputerState;
  hostConnected: boolean;
  size: string;
  /** As billing says now; null when billing could not answer. */
  plan: ComputerPlan | null;
  usagePlan: UsagePlan | null;
  /** A free organization's trial end: before it the computer never parks (parking.ts). */
  trialEndsAt: string | null;
  /** Billing refuses the organization since then: a free one parks at its next idle check. */
  haltedAt: string | null;
  lastActivityAt: string | null;
  nextIdleCheckAt: string | null;
  slackTeamName: string | null;
  /**
   * What this object stores, in bytes (SQLite `databaseSize`: every page, indexes and freed pages too), so the most a
   * copy of its tables would carry (design 029). Read from the file's header: it costs nothing on a large object.
   */
  storedBytes: number;
  /** Why it is `failed` (work 111), with the error as the cloud gave it; null in any other state. */
  failure: { code: string | null; message: string | null; at: string } | null;
  /** Org's owed calls that ran out of tries (spec 18.6); null when Org could not answer. */
  dead: Dead[] | null;
}

/** What `notifyJoinRequest` did: whether the person who linked the workspace was told. */
export interface JoinRequestOutcome {
  installerNotified: boolean;
}

type SessionRow = {
  key: string;
  teamId: string;
  channelId: string;
  threadTs: string;
  ownerId: string | null;
  title: string;
  mode: CalvinMode | null;
  model: string | null;
  speed: string | null;
  status: string | null;
  updatedAt: number;
};

const SESSION_SELECT = `SELECT runner_key AS key, team_id AS teamId, channel_id AS channelId, thread_ts AS threadTs,
  owner_id AS ownerId, title, mode, model, speed, status,
  updated_at AS updatedAt FROM sessions`;
const PLAN_TTL_MS = 10 * 60_000;
/** Work 224: the tag an extra machine's host socket carries here, with its `mc_` id; a socket without one is the first machine's. */
const MACHINE_TAG = "machine:";
/**
 * Billing's admission, stale-while-revalidate (the RPC to the public edge and
 * its D1 was on every message's path). An "allowed" answer is served from
 * this object's storage for up to ADMISSION_MAX_AGE_MS; once it is older than
 * ADMISSION_FRESH_MS a message that uses it also re-checks in the background
 * (at most one re-check per ADMISSION_FRESH_MS). A refusal is stored as one
 * and never served: a refused organization asks billing on every message
 * and is admitted as soon as it has credits.
 *
 * The leak window for an organization that runs out of credits: messages
 * within ADMISSION_FRESH_MS of the last completed check, plus the message
 * that starts the re-check, are admitted; once the re-check lands, the next
 * message is refused. When billing cannot answer, cached admissions go on
 * for at most ADMISSION_MAX_AGE_MS after the last answer; then the check is
 * on the path again and throws, and the queue retries. Each check takes a
 * generation number when it starts; an answer older than the stored one is
 * dropped, so a slow re-check never overwrites a newer refusal.
 */
export const ADMISSION_FRESH_MS = 60_000;
export const ADMISSION_MAX_AGE_MS = 10 * 60_000;
/**
 * How long published bots pass over the platform's models once their provider refused a turn for credits: they run on
 * their owner's plan where it serves. All of the organization's bots, not only the one refused, as its credits are one.
 * A span, as nothing says when it ends: billing admits throughout (its view of the credits and the key's limit differ).
 * After it, one turn finds out again, and runs again on the plan.
 */
const PLATFORM_SPENT_MS = 10 * 60_000;
/** The owed group of the billing notices to Slack: one, so a paywall, its `admitted` and the next go in order. */
const BILLING_NOTICES = "slack-billing";

/** The stored admission (settings `admission`): the check's generation, billing's answer, and when the check started. */
interface StoredAdmission {
  generation: number;
  allowed: boolean;
  checkedAt: number;
  /** The warning billing gave with it (086), owed to Slack once per reason when it admits a turn. */
  warning?: BillingWarning;
}
/**
 * A Durable Object has one instance, so a `running` row no drain of this
 * instance holds was left by an evicted one. The constructor recovers them
 * all; the alarm leaves a few seconds' grace (SLACK_STRANDED_GRACE_MS) and
 * fires again within SLACK_STRANDED_MS of a drain it found in flight, so an
 * eviction mid-drain is caught by then at the latest (sooner by any accept).
 */
export const SLACK_STRANDED_GRACE_MS = 5_000;
export const SLACK_STRANDED_MS = 60_000;
const DEFINITION_TIMEOUT_MS = 10_000;
/** A drain re-reads the organization's repositories at most this often (`definitionCheckedAt`). */
const DEFINITION_RECHECK_MS = 60_000;
/** What an agent may do, reading only: `workflows` has no such level. */
const READ_GITHUB_PERMISSIONS: typeof AGENT_GITHUB_PERMISSIONS = Object.fromEntries(Object.keys(AGENT_GITHUB_PERMISSIONS).filter((name) => name !== "workflows").map((name) => [name, "read" as const]));

type AlarmPurpose = typeof OWED_PURPOSE | "lifecycle" | "slack" | "idle" | "pool" | "assign" | "billing" | "size" | "model" | "agent" | "recover" | "machine" | "dial" | "fallback" | "org-codex" | "machines" | "machine-minutes";

/** How soon a refused `Org.acceptMachine` is tried again. */
const MACHINE_RETRY_MS = 30_000;
/** A ready machine whose host has not dialed within this is a failed start: its VM is rebuilt. */
export const HOST_DIAL_MS = 15 * 60_000;
/** Rebuilds in a row before the waiting entries are reported `computer_unavailable`. */
const HOST_DIAL_REBUILDS = 1;
/** The states in which no runner of the machine can still run: its VM is gone or going. Not `waking`: the new VM's host may be up. */
const MACHINE_GONE: ReadonlySet<ComputerState> = new Set(["parking", "parked", "failed", "deleting", "deleted"]);
/** The settings the Slack actor carries over (spec 43.1); the bot token goes sealed. */
const SLACK_SETTINGS = ["slackTeamId", "slackTeamName", "slackBotUserId", "slackBotToken", "slackInstallerUserId"];

/** How soon an upsize that is waiting (host not connected yet, a session working) looks again. */
export const SIZE_RECHECK_MS = 60_000;

/** How long a resolved organization model key is reused before the account is asked again. */
/** A stored model key older than this is re-read from the account in the background (work 058); changes are pushed sooner. */
const MODEL_KEY_RECHECK_MS = 60 * 60_000;
/** How long "no key yet" is believed, and how often provisioning is asked for. */
const MODEL_KEY_MISS_TTL_MS = 60_000;
const MODEL_KEY_PROVISION_INTERVAL_MS = 10 * 60_000;

/** How long a claimed computer's host has to say hello as the organization before it is logged as lost. */
export const ASSIGN_ACK_MS = 3 * 60_000;
/** How long after a token GitHub did not end it is asked again. */
const REVOKE_AGAIN_MS = 60_000;
/** Work 224: one wake asked per machine in this long; the wake itself takes about 20 seconds. */
const MACHINE_WAKE_DEBOUNCE_MS = 2 * 60_000;
/** How often the first machine looks at its extras' hosts for one to put to sleep. */
const MACHINES_CHECK_MS = 5 * 60_000;
/** How long an unanswered `capture` is waited for before it is asked again. */
const CAPTURE_WAIT_MS = 10 * 60_000;

/** How often an organization's object reminds the pool to look at itself. */
const POOL_KICK_INTERVAL_MS = 5 * 60_000;

/** What the host on `ws` said in its hello that it takes: nothing below 9. */
const hostFeatures = (ws: WebSocket): string[] => (socketProtocol(ws) < SESSION_PROTOCOL ? [] : ((ws.deserializeAttachment() as HostAttachment | null)?.features ?? []));

export class ComputerDurableObject extends DurableObject<ComputerEdgeEnv> implements ComputerRpc {
  /** The other actors of tracks and threads (actors/addresses.ts); fields, so a test puts its own. */
  actors = {
    log: (sessionId: string) => logOf(this.env, sessionId),
    org: () => orgOf(this.env, this.accountId()),
    slack: () => slackOf(this.env, this.accountId()),
    live: () => liveOf(this.env, this.accountId()),
    threadWriter: (id: string) => threadWriterOf(this.env, id),
    /** Another of the organization's machines' Computer (work 224), by its `mc_` id. */
    computer: (machine: string) => computerOf(this.env, machine),
  };
  private readonly lifecycle: ComputerLifecycle;
  private readonly secrets: SecretsStore;
  private readonly botRepos: BotRepositories;
  private readonly reach: GitHubReach;
  private readonly botTokens: BotTokens;
  private readonly botGrantLists: BotGrants;
  private readonly publishedBots: PublishedBots;
  /**
   * Work 097, 6b: subscription routing behind one seam (model-access.ts).
   * `models`: members' subscriptions and each session's model route (work
   * 077); `agents`: the person's agent from the dashboard (work 081);
   * `codes`: connect and link codes (works 082, 083); `slack`: `!claude`,
   * `!codex`, `!link` and their modals, undefined in the public build.
   */
  private readonly access: ModelAccess;
  private readonly fallbacks: OrgFallbacks;
  private readonly connections: ComputerConnections;
  private readonly billing: ComputerRuntimeBilling;
  /** Work 054: the gateway's telemetry events (telemetry/computer.ts); sends nothing unless configured. */
  private readonly telemetry: ComputerTelemetry;
  /** Work 074: the organization's tunnel and preview names (previews.ts). */
  private readonly previews: ComputerPreviews;
  /** Work 168: the CI queue's requests to oc-ci on the host (ci-link.ts). */
  private readonly ci = new ComputerCiLink({ socket: () => this.socket() });
  /** Work 084: the organization's API keys as the wire knows them (keys.ts). */
  private readonly keys: ComputerKeys;
  private readonly apiTelemetry: ApiTelemetry;
  /** Work 084: the session API, its rows and the host's session frames (session-drain.ts). */
  private readonly api: ComputerSessionsApi;
  private readonly appConnections: AppConnections;
  /** This object's storage as the shared actor module's `Sql` (durable/sql.ts). */
  private readonly store: Sql;
  private pool?: ComputerPool;
  /** The organization's managed model key, in memory only (never stored here, never logged). */
  private refreshingModelKey?: Promise<string | null>;
  private provisioningModelKey?: Promise<void>;
  /** The background admission re-check in flight (`admit`), and when the last one started. */
  private recheckingAdmission?: Promise<void>;
  private admissionRecheckedAt = 0;
  /** The create in flight: concurrent creates of one organization share it, so it claims at most one pool computer. */
  private ensuring?: Promise<LifecycleReply>;
  /** A size reconciliation asked for while one ran: it looks once more when that one ends. */
  private reconcileAgain = false;
  /** Unsealed values by purpose, context and ciphertext (work 068 §3d); a changed ciphertext is a new entry. Memory only. */
  private readonly unsealed = new Map<string, string>();
  /** When this instance started, and when it last accepted a host socket: the restart-loop diagnosis (`diagnose`). */
  private readonly bootedAt = Date.now();
  private lastAcceptAt = 0;
  private bootSaid = false;
  private readonly slackToken = new SlackToken(() => this.actors.slack().forHost());
  /** The size reconciliation and the billing tick in flight: run off the alarm's path, never twice at once. */
  private reconciling?: Promise<void>;
  private billingRun?: Promise<void>;
  /** The alarm purposes whose handlers are running in this instance: a claim of one of these is never run again beside it. */
  private readonly alarmRunning = new Set<string>();

  constructor(ctx: DurableObjectState, env: ComputerEdgeEnv) {
    super(ctx, env);
    const sql = ctx.storage.sql;
    sql.exec(`
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS alarms (purpose TEXT PRIMARY KEY, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions (
        runner_key TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        team_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        thread_ts TEXT NOT NULL,
        owner_id TEXT,
        title TEXT NOT NULL,
        mode TEXT,
        model TEXT,
        sdk_session_id TEXT,
        fork_path TEXT,
        status TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS dispatches (
        id TEXT PRIMARY KEY,
        runner_key TEXT NOT NULL,
        payload TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS dispatches_ready ON dispatches (state, created_at);
      CREATE TABLE IF NOT EXISTS people (
        slack_user_id TEXT PRIMARY KEY,
        dir TEXT NOT NULL,
        git_name TEXT NOT NULL,
        git_email TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS slack_events (event_id TEXT PRIMARY KEY, received_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS slack_messages (message_key TEXT PRIMARY KEY, received_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS slack_queue (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        payload TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        available_at INTEGER NOT NULL,
        last_error TEXT
      );
      CREATE TABLE IF NOT EXISTS install_nonces (
        nonce_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS join_requests (
        slack_user_id TEXT PRIMARY KEY,
        installer_notified INTEGER NOT NULL,
        notified_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS notices (thread_key TEXT NOT NULL, kind TEXT NOT NULL, PRIMARY KEY (thread_key, kind));
      CREATE TABLE IF NOT EXISTS billing_warnings (recipient TEXT NOT NULL, kind TEXT NOT NULL, PRIMARY KEY (recipient, kind));
      CREATE TABLE IF NOT EXISTS dashboard_members (member TEXT PRIMARY KEY, user_id TEXT NOT NULL);
    `);
    claimColumns(sql);
    // Columns added after the table first shipped (lifecycle.ts's pattern). `thread_key`:
    // `<channel>:<thread ts>`, a row's chain (NULL on older rows: a chain of its own).
    // `started_at`: when it was claimed `running`, for the stranded-row recovery.
    for (const column of ["thread_key TEXT", "started_at INTEGER"]) {
      try {
        sql.exec(`ALTER TABLE slack_queue ADD COLUMN ${column}`);
      } catch {
        // Already there.
      }
    }
    this.lifecycle = new ComputerLifecycle({
      sql,
      cloud: () => {
        if (!env.RUNTIMES) throw new ComputersNotConfigured(["RUNTIMES"]);
        return new PlatformComputerCloud(env.RUNTIMES);
      },
      missingConfig: () => missingEdgeConfig(env),
      hostToken: (organizationId) => {
        if (!env.COMPUTER_HOST_TOKEN_KEY) throw new ComputersNotConfigured(["COMPUTER_HOST_TOKEN_KEY"]);
        return hostToken(env.COMPUTER_HOST_TOKEN_KEY, organizationId);
      },
      gatewayUrl: (organizationId) => {
        if (!env.COMPUTER_HOST_GATEWAY_URL) throw new ComputersNotConfigured(["COMPUTER_HOST_GATEWAY_URL"]);
        return gatewayUrl(env.COMPUTER_HOST_GATEWAY_URL, organizationId);
      },
      setAlarm: (at) => this.schedule("lifecycle", at),
      hostConnected: () => this.socket() !== undefined,
      zones: () => zones(env),
      sizes: () => sizes(env),
      selfManaged: () => selfManagedVms(env),
      onReady: () => {
        this.noteActivity();
      },
    });
    this.reach = new GitHubReach({
      account: () => this.account(),
      setting: (key) => this.setting(key),
      put: (key, value) => this.put(key, value),
      drop: (key) => void sql.exec("DELETE FROM settings WHERE key = ?", key),
    });
    this.botRepos = new BotRepositories(sql);
    this.botTokens = new BotTokens({
      sql,
      repositories: this.botRepos,
      seal: (token, bot) => seal(token, this.env.BLUE_CHANNEL_ENCRYPTION_KEY, "bot-github-token", bot),
      unseal: (sealed, bot) => unseal(sealed, this.env.BLUE_CHANNEL_ENCRYPTION_KEY, "bot-github-token", bot),
      revoke: revokeInstallationToken,
      // Again and again: it ends by itself, as none outlives its hour.
      owe: (bot) => owed.add(this.store, { group: `bot-tokens:${bot}`, key: `bot-tokens:${bot}`, call: "bot-tokens", body: bot, at: Date.now() + REVOKE_AGAIN_MS, schedule: { every: REVOKE_AGAIN_MS } }),
    });
    this.publishedBots = new PublishedBots(sql);
    this.secrets = new SecretsStore({
      sql,
      encryptionKey: () => env.BLUE_CHANNEL_ENCRYPTION_KEY,
      member: async (userId) => (await this.actors.slack().principal(userId)) !== null,
      instructs: (key, userId) => this.instructs(key, userId),
      publishedBot: (key) => this.botOf(key) !== null,
      slack: (method, body) => this.slack(method, body),
      session: (key) => this.secretSession(key),
      push: (which) => this.pushSecrets(which),
      // Lazy: `this.access` is built below.
      linkOfSlack: (slackUserId) => this.access.agents.linkOfSlack(slackUserId),
      isAdmin: (member) => this.actors.org().isAdmin(member),
      name: (slackUserId) => this.actors.slack().userName(slackUserId),
      wake: (session, userId, text, ts) => this.wakeSession(session, userId, text, ts),
    });
    this.fallbacks = new OrgFallbacks({
      sql,
      encryptionKey: () => env.BLUE_CHANNEL_ENCRYPTION_KEY,
      accountId: () => this.setting("accountId"),
      legacy: (provider) => this.legacyOrgKey(provider),
      dropLegacy: (provider) => {
        const names = ORG_KEY_SETTINGS[provider];
        this.remove(names.sealed, names.last4, names.setAt);
      },
      verify: (provider, kind, value) => this.verifyFallback(provider, kind, value),
    });
    this.access = createModelAccess({
      sql,
      encryptionKey: () => env.BLUE_CHANNEL_ENCRYPTION_KEY,
      accountId: () => this.accountId(),
      teamId: () => this.setting("slackTeamId") ?? "",
      slack: (method, body) => this.slack(method, body),
      harnesses: () => this.harnesses(),
      host: () => this.liveHost(),
      managedRoute: async () => (await this.managedModel((await this.organizationModelKey()).key)).route,
      orgCodexRoute: () => this.orgCodexRoute(),
      orgClaudeRoute: async () => orgClaudeRoute(this.liveHost()?.profiles, await this.orgModelKey("anthropic")),
      orgFallbacks: {
        addClaude: (label, token, addedBy) => this.fallbackConnected("anthropic", () => this.fallbacks.add("anthropic", "subscription", label, token, addedBy)),
        addChatgpt: (label, tokens, addedBy) => this.fallbackConnected("openai", () => this.fallbacks.addChatgpt(label, tokens, addedBy)),
        chatgptLogins: () => this.fallbacks.chatgptLogins(),
        updateChatgpt: (id, tokens) => this.fallbacks.updateChatgpt(id, tokens),
        invalidate: async (id) => {
          const change = this.fallbacks.invalidate(id);
          if (change) await this.fallbackChanged(change);
        },
      },
      send: (frame) => this.send(frame),
      schedule: (purpose) => this.purposeScheduler(purpose),
      liveSessions: () => this.liveSessions(),
      session: (key) => this.modelSession(key),
      // A token connected on the dashboard (`web:<id>`, work 081) has nobody in Slack to tell.
      directMessage: (userId, text) => (userId.startsWith(WEB_OWNER_PREFIX) ? Promise.resolve(false) : this.directMessage(userId, text)),
      threadUrl: (channelId, threadTs) => slackThreadUrl(this.setting("slackTeamId") ?? "", channelId, threadTs) ?? undefined,
      // Lazy: `this.telemetry` is built below.
      telemetry: (name, fields) => this.telemetry.subscription(name, fields),
      slackInstalled: () => {
        const installed = !!this.setting("slackTeamId");
        const teamName = this.setting("slackTeamName");
        return { installed, ...(teamName ? { teamName } : {}) };
      },
      poolProbe: (token, user) => (this.poolTarget() > 0 ? (this.poolObject().poolProbe(token, user) as Promise<PoolProbeResult>) : null),
      transaction: (fn) => this.ctx.storage.transactionSync(fn),
      waitUntil: (task) => ctx.waitUntil(task),
      slackUserName: (userId) => this.actors.slack().userName(userId),
      connectCodeIndex: {
        put: (hash, expiresAt) => this.computerObject(connectCodeIndexName(hash)).indexConnectCode(hash, this.accountId(), expiresAt),
        forget: (hash) => this.computerObject(connectCodeIndexName(hash)).forgetConnectCode(hash),
      },
    });
    // Work 080: connections people grant the computer from Slack.
    this.connections = new ComputerConnections({
      slack: (method, body) => this.slack(method, body),
      session: (key) => this.runnerSession(key),
      threadNames: (subject) => this.threadNames(subject),
      // Strict: a grant needs a known driver, so a session Org has no record of is its owner's alone.
      instructs: (key, userId) => this.instructs(key, userId, true),
      publishedBot: (key) => this.publishedBot(key),
      linkOfSlack: (slackUserId) => this.access.agents.linkOfSlack(slackUserId),
      connectorName: (id) => this.account().connectorName(id),
      grantable: (userId, service) => this.account().grantableComputerConnections(userId, service),
      grant: (input) => this.account().grantOwnComputerServiceConnection(input),
      wake: (session, userId, text, ts) => this.wakeSession(session, userId, text, ts),
      origin: () => publicOrigin(this.env),
      links: new ConnectionLinks(sql),
      connectUrl: (token) =>
        `${publicOrigin(this.env)}/api/managed-agents/computer/connect#org=${encodeURIComponent(this.accountId())}&link=${encodeURIComponent(token)}`,
      slackEmail: (slackUserId) =>
        [...sql.exec<{ git_email: string }>("SELECT git_email FROM people WHERE slack_user_id = ?", slackUserId)][0]?.git_email,
      threadUrl: (session) => slackThreadUrl(this.setting("slackTeamId") ?? "", session.channelId, session.threadTs) ?? undefined,
      owned: (ownerUserIds) => this.account().ownComputerConnections(ownerUserIds),
      revoke: (input) => this.account().revokeOwnComputerServiceConnection(input),
      move: (from, to) => this.account().moveSlackConnections(from, to),
    });
    // Work 080 in the app: an API session's connection ask, answered by the signed-in person.
    this.appConnections = new AppConnections({
      row: (sessionId) => this.api.row(sessionId),
      userOf: (member) => this.userOf(member),
      slackOf: (member) => linkedSlackUser(this.access, member, this.userOf),
      connectorName: (id) => this.account().connectorName(id),
      grantable: (userId, service) => this.account().grantableComputerConnections(userId, service),
      owned: (ownerUserIds) => this.account().ownComputerConnections(ownerUserIds),
      connectorToAsk: (q) => this.account().connectorToAsk(q),
      grant: (input) => this.account().grantOwnComputerServiceConnection(input),
      granted: (sessionKey, service) => this.send({ t: "connection-granted", sessionKey, service }),
    });
    this.botGrantLists = new BotGrants({
      account: () => this.account(),
      ownersOf: (member) => this.appConnections.ownersOf(member),
      rows: (bot) => this.botRepos.rows(bot),
      reached: () => this.reach.refresh(),
      put: (bot, id, rights) => this.putBotRepository(bot, id, rights),
      remove: (bot, id) => this.removeBotRepository(bot, id),
      listed: (bot) => this.reach.listed(bot),
      relist: (bot) => this.reach.relist("named", bot),
      secrets: this.secrets,
      pushSecrets: (bot) => this.pushBotSecrets(bot),
    });
    this.billing = new ComputerRuntimeBilling({
      sql,
      billable: () => {
        const accountId = this.setting("accountId");
        return Boolean(accountId) && !isPoolId(accountId!);
      },
      usage: (segment) => ({
        orgId: this.accountId(),
        // The usage endpoint wants serverless agents' attribution; a computer
        // has no deployment or agent, so both name the computer.
        deploymentId: "computer",
        agentId: "computer",
        sessionId: segment.runnerKey,
        microvmId: this.lifecycle.row()?.resourcePrefix ?? "computer",
      }),
      config: () => env,
    });
    this.previews = new ComputerPreviews({
      sql,
      env,
      // The machine's: each machine has its own tunnel, and a preview's claim names the Computer that serves it.
      organizationId: () => this.machineId(),
      seal: (value, context) => seal(value, env.BLUE_CHANNEL_ENCRYPTION_KEY, "tunnel-token", context),
      unseal: (sealed, context) => this.unsealCached(sealed, "tunnel-token", context),
      send: (command) => this.send(command),
    });
    this.telemetry = new ComputerTelemetry({
      env,
      waitUntil: (promise) => ctx.waitUntil(promise),
      accountId: () => this.setting("accountId"),
      socket: () => this.socket(),
    });
    // Work 084 instrumentation: one event per unit of work, all joining the object's open batch
    // (one Tinybird POST per BATCH_MS, telemetry/batch.ts), never a POST per event.
    const batch = new TelemetryBatch({ open: () => this.telemetry.invocation(), waitUntil: (promise) => ctx.waitUntil(promise) });
    this.apiTelemetry = new ApiTelemetry({
      emit: (write) => batch.emit(write),
      surfaceOf: (sessionId) => this.surfaceOf(sessionId),
    });
    this.keys = new ComputerKeys({
      sql,
      kv: env.WIRE_KEYS,
      organizationId: () => this.setting("accountId"),
      tunnelId: () => this.previews.tunnelId(),
      revoked: (keyId) => this.send({ t: "revoked", keyId }) !== false,
      waitUntil: (promise) => ctx.waitUntil(promise),
      telemetry: this.apiTelemetry,
    });
    // The shared actor module's tables (spec 36.7): the drains owed here, and the billing notices owed to Slack. Its alarm is this object's purpose `owed`.
    this.store = {
      ...sqlOf(ctx.storage),
      arm: (at) => {
        if (at === null) sql.exec("DELETE FROM alarms WHERE purpose = ?", OWED_PURPOSE);
        // The row is stored in this step and is the truth; a refused platform alarm is said, not swallowed.
        else void this.schedule(OWED_PURPOSE, at).catch((error) => console.error(JSON.stringify({ level: "error", event: "computer.alarm_arm_failed", purpose: OWED_PURPOSE, message: errorText(error) })));
      },
    };
    migrate(this.store, []);
    this.api = new ComputerSessionsApi({
      sql,
      store: this.store,
      env,
      organizationId: () => this.accountId(),
      host: () => this.apiHost(),
      send: (frame) => this.send(frame),
      blocked: (spec, bot) => {
        const socket = this.socket();
        if (!socket) return undefined;
        return subjectBlocked(spec, bot, hostFeatures(socket)) ?? (socketProtocol(socket) >= SESSION_PROTOCOL ? deliveryRefusal(spec, this.api.rowByKey(spec.key)) : undefined);
      },
      publishedBot: (id) => this.publishedBots.having(id, botWorkspaceRepos(this.botRepos.of(id), this.reach.listed(id))),
      botName: (id) => this.publishedBots.nameOf(id),
      tellHeld: (sessionId) => this.oweHeld(sessionId),
      routeSession: async (session, member, slackUser) => {
        const socket = this.socket();
        const stale = socket !== undefined && staleProtocol(socket);
        const old = actorRefusal(session, this.ci.hostProtocol(), stale);
        // The host dials again within seconds, and its hello makes what waits due.
        if (old && stale) socket.close(HOST_AGAIN, "say hello again");
        if (old) return { session, error: old };
        // A session with no row is no person's: `routeBot` refuses it.
        if (this.botOf(session.key) !== null) return this.routeBot(session);
        const routed = await routeApiSession({ access: this.access, profiles: () => this.liveHost()?.profiles, send: (frame) => this.send(frame), userOf: this.userOf }, session, member, slackUser);
        this.routeResolved(session, routed);
        return routed;
      },
      closeHost: (code, reason) => this.socket()?.close(code, reason),
      wake: () => this.wakeForApi(),
      machines: () => this.machinesNow(),
      wantMachine: (machine) => this.ctx.waitUntil(this.wantMachine(machine)),
      computerStatus: () => this.apiComputerStatus(),
      subscriptionOf: async (member) => {
        const user = this.userOf(member);
        return user ? memberSubscription(this.access, user, async (provider) => (await this.orgModelKey(provider)) !== null) : null;
      },
      admitted: (row) => this.admitSpend(row),
      wakeAhead: () => this.wakeAhead(),
      planRefusal: async (ofBot) => ((await this.needsSubscription()) ? (ofBot ? BOT_FREE_PLAN_REFUSAL : freePlanRefusal(publicOrigin(this.env))) : undefined),
      sendOwed: (call, body) => this.sendOwed(call, body),
      slackPerson: (slackUserId) => this.person(slackUserId),
      linkOfSlack: (slackUserId) => this.access.agents.linkOfSlack(slackUserId),
      secretsFor: async (row) => row.bot !== null ? this.secrets.forBot(row.bot) : this.secrets.forSession(row.key, this.secretsOwner(row), this.scheduleKey(row.key)),
      secretsRev: () => this.secrets.rev(),
      filePasses: async (sessionId, files) => {
        const token = await this.slackToken.get();
        return token ? filePasses(files, token, { organizationId: this.accountId(), sessionId }, env.BLUE_CHANNEL_ENCRYPTION_KEY) : {};
      },
      slackTeamId: () => this.setting("slackTeamId"),
      keys: this.keys,
      tunnelId: () => this.previews.tunnelId(),
      waitUntil: (promise) => ctx.waitUntil(promise),
      scheduleRecover: (at) => this.scheduleRecover(at),
      setting: (key) => this.setting(key),
      put: (key, value) => this.put(key, value),
      machineGone: () => MACHINE_GONE.has(this.lifecycle.row()?.state ?? "ready"),
      telemetry: this.apiTelemetry,
      log: (sessionId) => this.actors.log(sessionId),
      live: () => this.actors.live(),
      threadWriter: (id) => this.actors.threadWriter(id),
      threadWriterFor: (place, sessionId, emit) => claimThreadWriter(this.env, this.actors.slack(), place, sessionId, emit),
      chooseHarness: (row, harness) => {
        // The owner's default is the owner's: a bot's thread runs what it was started with.
        if (!row.bot) return this.chooseHarness(row.key, row.ownerId ?? row.ownerUserId ?? "", harness);
        if (harness) this.access.models.setHarness(row.key, harness);
      },
      slackOfMember: (member) => this.slackOfMember(member),
      transaction: (fn) => ctx.storage.transactionSync(fn),
    });
    // The retired Work board's stamp: its triggers moved a counter on every session and person write.
    sql.exec(`
      DROP TRIGGER IF EXISTS work_stamp_sessions_insert; DROP TRIGGER IF EXISTS work_stamp_sessions_update; DROP TRIGGER IF EXISTS work_stamp_sessions_delete;
      DROP TRIGGER IF EXISTS work_stamp_people_insert; DROP TRIGGER IF EXISTS work_stamp_people_update; DROP TRIGGER IF EXISTS work_stamp_people_delete;
      DROP TABLE IF EXISTS work_stamp;
    `);
    // A deploy that raises the minimum reaches the sockets that hibernated through it: they are closed here.
    closeOldHosts(ctx.getWebSockets());
  }

  /**
   * One line of the restart-loop diagnosis (2026-12-31: a Computer restarted every ~3.7 s for 23 minutes, each time
   * about a second into its owed alarm, with its host dialing again): the instance's age and its host sockets beside
   * what is asked. Info level; never throws.
   */
  private diagnose(event: string, fields: Record<string, unknown> = {}): void {
    try {
      const now = Date.now();
      // The instance's first host event says it is new (after a deploy, an eviction, a hibernated socket's message, or a
      // reset): said here, not in the constructor, so an instance that never meets a host logs nothing (a test's
      // background instance logging as its environment closes fails the run). `sockets`: the host sockets that
      // outlived the last instance (hibernation); none after a reset, which ends them.
      if (!this.bootSaid) {
        this.bootSaid = true;
        console.log(JSON.stringify({ level: "info", event: "computer.boot", org: this.setting("accountId") ?? null, up_ms: now - this.bootedAt, sockets: this.ctx.getWebSockets().length }));
      }
      const main = this.ctx.getWebSockets().filter((socket) => this.machineOf(socket) === null);
      console.log(JSON.stringify({
        level: "info", event, org: this.setting("accountId") ?? null, up_ms: now - this.bootedAt,
        host_sockets: main.length, host_open: main.filter((socket) => socket.readyState === WebSocket.OPEN).length,
        since_accept_ms: this.lastAcceptAt ? now - this.lastAcceptAt : null, ...fields,
      }));
    } catch {
      // A diagnosis line is never worth a failure.
    }
  }

  // ------------------------------------------------------------------ settings

  /**
   * Records which dashboard user a member id is (work 157). A dashboard user id that is no WorkOS id (our own
   * UUIDs) hashes to its member id (`usr_x…`), which nothing can invert; model access keys the person by the
   * dashboard user id. Every dashboard call that names the user records it, so an API session's owner resolves.
   */
  private async noteDashboardUser(userId: string): Promise<void> {
    const member = await memberId(userId);
    if (workOsUserOf(member)) return;
    this.ctx.storage.sql.exec(
      "INSERT INTO dashboard_members (member, user_id) VALUES (?, ?) ON CONFLICT(member) DO UPDATE SET user_id = excluded.user_id",
      member,
      userId,
    );
  }

  /** The same from the session API (http/api/dispatch.ts): who only ever used an API key is in no dashboard call. */
  async notePerson(accountId: string, userId: string): Promise<void> {
    this.bind(accountId);
    await this.noteDashboardUser(userId);
  }

  /** The dashboard user id behind a member id: a WorkOS member's own, else the one a call of theirs recorded. */
  private readonly userOf = (member: string): string | null =>
    workOsUserOf(member) ??
    [...this.ctx.storage.sql.exec<{ userId: string }>("SELECT user_id AS userId FROM dashboard_members WHERE member = ?", member)][0]?.userId ??
    null;

  private setting(key: string): string | undefined {
    return [...this.ctx.storage.sql.exec<{ value: string }>("SELECT value FROM settings WHERE key = ?", key)][0]?.value;
  }

  private put(key: string, value: string): void {
    this.ctx.storage.sql.exec(
      "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      key,
      value,
    );
  }

  /**
   * The features of the host's hello, kept (work 082, harnesses.ts): what the
   * computer can run while it is parked or disconnected; the next hello
   * replaces them, so a downgraded host drops what it no longer lists.
   */
  private recordHostFeatures(features: readonly string[]): void {
    const previous = this.keptHostFeatures();
    const next = [...features];
    if (previous && previous.length === next.length && previous.every((f, i) => f === next[i])) return;
    this.put("hostFeatures", JSON.stringify(next));
    this.keptFeatures = { value: next };
    console.log(JSON.stringify({ level: "info", event: "computer.host_features_changed", features: next, first: previous === undefined }));
  }

  /**
   * The parsed `hostFeatures` setting, read once per object: every agent
   * view asks for the harnesses, and the setting only changes through
   * `recordHostFeatures`, which refreshes this. Unset until first read, so a
   * restarted object loads what the last hello left in storage.
   */
  private keptFeatures?: { value: string[] | undefined };
  private keptHostFeatures(): string[] | undefined {
    if (this.keptFeatures) return this.keptFeatures.value;
    const raw = this.setting("hostFeatures");
    let value: string[] | undefined;
    if (raw !== undefined) {
      try {
        const v: unknown = JSON.parse(raw);
        if (Array.isArray(v)) value = v.filter((f): f is string => typeof f === "string");
      } catch {
        // Unreadable: as if never recorded.
      }
    }
    this.keptFeatures = { value };
    return value;
  }

  /** The features of the host's latest hello; undefined when it has never said hello. */
  private hostFeatures(): string[] | undefined {
    // A host that said hello before hellos were kept is still on its socket.
    return this.keptHostFeatures() ?? this.liveHost()?.features;
  }

  /**
   * The profiles a host at protocol 5 listed in its hello (work 097), kept as
   * its features are and read once per object. A hello without any (its model
   * proxy is down) leaves them; a hello below 5 forgets them.
   */
  private keptProfiles?: { value: ModelProfile[] | undefined };
  private keptHostProfiles(): ModelProfile[] | undefined {
    if (this.keptProfiles) return this.keptProfiles.value;
    let value: ModelProfile[] | undefined;
    try {
      value = helloProfiles(JSON.parse(this.setting("hostProfiles") ?? "null"));
    } catch {
      // Unreadable: as if never recorded.
    }
    this.keptProfiles = { value };
    return value;
  }

  private recordHostProfiles(profiles: ModelProfile[] | undefined): void {
    if (JSON.stringify(profiles) === JSON.stringify(this.keptHostProfiles())) return;
    if (profiles) this.put("hostProfiles", JSON.stringify(profiles));
    else this.remove("hostProfiles");
    this.keptProfiles = { value: profiles };
    console.log(JSON.stringify({ level: "info", event: "computer.host_profiles_changed", profiles: profiles?.map((p) => p.name) ?? null }));
  }

  /** The harnesses this computer can run (harnesses.ts): by its host's profiles once it has listed them, by its features until then. */
  private harnesses(): CalvinHarness[] {
    const profiles = this.keptHostProfiles();
    return profiles ? profileHarnesses(profiles) : computerHarnesses(this.hostFeatures());
  }

  /** The connected host's `features` and the `profiles` kept from its hello; undefined when none is connected. */
  private liveHost(): { features: string[]; profiles?: ModelProfile[] } | undefined {
    const socket = this.socket();
    if (!socket) return undefined;
    const profiles = this.keptHostProfiles();
    try {
      const a = socket.deserializeAttachment() as HostAttachment | null;
      return { features: a?.features ?? [], ...(profiles ? { profiles } : {}) };
    } catch {
      return { features: [] };
    }
  }

  /** The host the sessions API sees: none until its welcome is sent. */
  private apiHost(): { features: string[]; profiles?: ModelProfile[] } | undefined {
    const socket = this.socket();
    if (!socket) return undefined;
    try {
      if ((socket.deserializeAttachment() as HostAttachment | null)?.welcomed === false) return undefined;
    } catch {
      // An unreadable attachment: an old socket, welcomed long ago.
    }
    return this.liveHost();
  }

  private markWelcomed(ws: WebSocket): void {
    try {
      const a = ws.deserializeAttachment() as HostAttachment | null;
      if (a) ws.serializeAttachment({ ...a, welcomed: true } satisfies HostAttachment);
    } catch {
      // An unreadable attachment reads as welcomed already.
    }
  }

  private remove(...keys: string[]): void {
    for (const key of keys) this.ctx.storage.sql.exec("DELETE FROM settings WHERE key = ?", key);
  }

  /** This object is the organization's: the first call names it, later ones must agree. */
  private bind(accountId: string): void {
    const bound = this.setting("accountId");
    if (!bound) this.put("accountId", accountId);
    else if (bound !== accountId) throw new Error("computer object bound to another organization");
  }

  private accountId(): string {
    const accountId = this.setting("accountId");
    if (!accountId) throw new Error("computer object is not bound to an organization");
    return accountId;
  }

  /** This object's name when it is an organization's machine after its first (`mc_…`, work 224); else undefined. */
  private extraMachine(): string | undefined {
    const named = this.ctx.id.name;
    return named && isExtraMachine(named) ? named : undefined;
  }

  /**
   * The machine this object is, as its host, its VM and Org's machine slot name it: an extra machine's own
   * `mc_` id, else the organization's (its first machine, spec 34.1). `accountId` stays the organization's.
   */
  private machineId(): string {
    return this.extraMachine() ?? this.accountId();
  }

  /** Org only (work 224): makes this `mc_` object the organization's machine, before anything else reaches it. */
  async bindMachine(org: string): Promise<void> {
    if (!this.extraMachine()) throw new Error("not an extra machine");
    if (isExtraMachine(org) || isPoolId(org)) throw new Error("an extra machine belongs to an organization");
    this.bind(org);
  }

  /** A start names the machine it runs on; the organization it binds is the machine's for the first, else already bound. */
  private bindStart(machine: string): void {
    const extra = this.extraMachine();
    if (extra ? machine !== extra : isExtraMachine(machine)) throw new Error("start sent to another machine's computer");
    if (extra) this.accountId();
    else this.bind(machine);
  }

  /** A host connects under its machine's id: the organization's for the first machine, its own `mc_` id for another. */
  private bindHost(hostId: string): void {
    const extra = this.extraMachine();
    if (!extra) return this.bind(hostId);
    if (hostId !== extra) throw new Error("host of another machine");
    this.accountId();
  }

  /** Warm pool computers to keep; none when the operator runs the VMs (work 105). */
  private poolTarget(): number {
    return selfManagedVms(this.env) ? 0 : poolSize(this.env.COMPUTER_POOL_SIZE);
  }

  private noteActivity(): void {
    this.put("lastActivityAt", String(Date.now()));
  }

  // ------------------------------------------------------------------ alarms

  // ------------------------------------------------------------------ tracks and threads (spec 36.3)

  async start(spec: StartSpec): Promise<void> {
    this.bindStart(spec.session.machine);
    if (spec.bot) this.publishedBots.named(spec.bot.id, spec.bot.name);
    await this.api.start(spec);
    this.ctx.waitUntil(this.publishMachine());
  }

  async stop(sessionId: string): Promise<void> {
    await this.api.stop(sessionId);
  }

  async drain(sessionId: string): Promise<void> {
    await this.api.drain(sessionId);
    // After the send, never before it: it calls the account and GitHub.
    this.ctx.waitUntil(this.refreshDefinitionIfStale());
  }

  async botTurnRefused(sessionId: string): Promise<boolean> {
    const row = this.api.row(sessionId);
    if (!row || row.bot === null) return false;
    this.put("platformSpentAt", String(Date.now()));
    // As it is routed when sent again: a looser answer would send it to the platform a second time.
    const owner = await this.actors.org().ownerOfBot(sessionId);
    return (await botOwnersRoute(this.access, row.key, owner, harnessOf(this.access, row), this.userOf)) !== undefined;
  }

  async watch(sessionId: string, until: number): Promise<void> {
    this.api.watch(sessionId, until);
  }

  async block(sessionId: string, blockId: string): Promise<void> {
    this.api.block(sessionId, blockId);
  }

  async setAccess(sessionId: string, access: Access, admins: string[]): Promise<void> {
    this.api.setAccess(sessionId, access, admins);
  }

  async setSurfaces(sessionId: string, surfaces: SessionSurface[]): Promise<void> {
    this.api.setSurfaces(sessionId, surfaces);
  }

  /**
   * Under the name `computer-slack-team:<team>`: the organization a Slack workspace was claimed for before the
   * Slack actor held the claims. Read by the Slack routes for an organization not imported yet; written by nothing.
   */
  teamAccount(): string | null {
    return this.setting("teamLinkAccountId") ?? null;
  }

  async changed(source: "org" | "slack"): Promise<void> {
    // An organization whose first act is the Slack install: this object is named by its id and not bound yet.
    const named = this.ctx.id.name;
    if (!this.setting("accountId") && named && !named.startsWith("computer-") && !isExtraMachine(named)) this.bind(named);
    if (!this.setting("accountId")) return;
    await (source === "org" ? this.readOrg(true) : this.readSlack(true));
  }

  /** Org's list of the organization's machines (work 224), for `machinesNow`. An Org that cannot say keeps the last list. */
  private async readMachines(): Promise<void> {
    try {
      const list = await this.actors.org().machines();
      this.put("machines", JSON.stringify(list));
      // An always-on machine (step 5) is kept awake by machinesCheck: looked at now, unless a look is already due.
      if (list.some((m) => m.kind === "alwaysOn")) await this.scheduleMachinesCheck(Date.now());
    } catch (error) {
      console.warn(JSON.stringify({ level: "warn", event: "computer.machines_read_failed", org: this.accountId(), message: errorText(error) }));
    }
  }

  /**
   * Org's part of what the host holds: each session's access and surfaces, the admins, the knowledge repository.
   * Never throws, but for Org's own `changed` (`owed`), which a failed read leaves owed, so Org tries it again.
   */
  private async readOrg(owed = false): Promise<void> {
    try {
      const got = await this.actors.org().forHost(this.machineId());
      // The first machine places the organization's sessions on its machines (work 224): Org's list, kept here.
      if (!this.extraMachine()) await this.readMachines();
      const before = this.setting("knowledge") ?? "";
      this.put("knowledge", got.knowledge ?? "");
      for (const session of got.sessions) {
        this.api.setAccess(session.sessionId, session.access, got.admins);
        // Absent from an Org deployed before surfaces.
        if (session.surfaces) this.api.setSurfaces(session.sessionId, session.surfaces);
      }
      if ((got.knowledge ?? "") !== before) await this.refreshDefinition();
      if (got.ci) await this.syncCiMarker(got.ci);
    } catch (error) {
      console.warn(JSON.stringify({ level: "warn", event: "computer.org_read_failed", message: errorText(error) }));
      if (owed) throw error;
    }
  }

  /** The Slack actor's part: people and the bot's credentials (passed to the host; the token stays in memory, slack-token.ts). Never throws. */
  private async readSlack(changed = false): Promise<void> {
    try {
      const got = await this.slackToken.read();
      await this.slackChanged(got.slack, changed);
      if (!this.socket()) return;
      if (got.people.length) this.send({ t: "people", people: got.people });
      // Unlinked: the host's credentials again, with the bot token emptied, so it stops using the old one.
      if (got.slack || changed) this.send({ t: "credentials", ...(await this.hostCredentials(undefined, got.slack)) });
    } catch (error) {
      console.warn(JSON.stringify({ level: "warn", event: "computer.slack_read_failed", message: errorText(error) }));
    }
  }

  /**
   * The Slack actor said its link changed. Linked: the machine starts (installing Slack is the moment someone
   * means to use it) and the installer's model access moves from their dashboard id to their Slack id;
   * unlinked: it moves back. `slackLinked` is the link this Computer last saw, so each happens once.
   */
  private async slackChanged(slack: Awaited<ReturnType<SlackRpc["forHost"]>>["slack"], start: boolean): Promise<void> {
    const before = this.setting("slackLinked");
    this.put("slackSeen", "1");
    if (slack) {
      // What the dashboard's overview shows of the link.
      this.put("slackBotSeen", slack.botUserId);
      this.put("slackNameSeen", slack.teamName ?? "");
      // What this object's session keys read; the token is the Slack actor's alone.
      this.put("slackTeamId", slack.teamId);
      this.put("slackBotUserId", slack.botUserId);
      if (slack.teamName) this.put("slackTeamName", slack.teamName);
      if (slack.installer) this.put("slackInstallerUserId", slack.installer.slackUser);
      const installer = slack.installer;
      if (before !== slack.teamId) {
        this.put("slackLinked", slack.teamId);
        // Model access keys people by their WorkOS user; the Slack actor names the installer's member id.
        const dashboardUser = installer?.member ? this.userOf(installer.member) : null;
        if (installer && dashboardUser) {
          await this.access.agents.rekey(dashboardUser, installer.slackUser);
          await this.connections.adopt(installer.slackUser);
        }
        if (installer) this.put("slackLinkedInstaller", installer.slackUser);
        else this.remove("slackLinkedInstaller");
      }
      // Installing Slack is the moment someone means to use the computer: it comes alive now, when there is none to use
      // (no row, deleted or failed); a reinstall never wakes a parked one.
      const row = this.lifecycle.row();
      if (start && (!row || row.state === "deleted" || row.state === "failed")) await this.ensureComputer(this.accountId());
    } else if (before) {
      await this.access.agents.unrekey(this.setting("slackLinkedInstaller"));
      this.remove("slackLinked", "slackLinkedInstaller", "slackBotSeen", "slackNameSeen");
      this.remove("slackTeamId", "slackTeamName", "slackBotUserId", "slackBotToken", "slackInstallerUserId");
      this.unsealed.clear();
    }
  }

  /**
   * The machine's slot in Org (spec 36.3): its lifecycle state and previews, under a revision that moves when
   * either changes. A refused or failed call is retried from the alarm table. Never throws.
   */
  private async publishMachine(): Promise<void> {
    try {
      const bound = this.setting("accountId");
      const view = this.lifecycle.view();
      if (!bound || isPoolId(bound) || !view) return;
      const machine = this.machineId();
      const domain = this.previews.config()?.domain;
      const previews = domain
        ? [...this.ctx.storage.sql.exec<{ name: string; sessionId: string }>(
            "SELECT p.name AS name, s.session_id AS sessionId FROM previews p JOIN sessions s ON s.runner_key = p.session ORDER BY p.name",
          )].map((row) => ({ sessionId: row.sessionId, name: row.name, url: `https://${row.name}.${domain}` }))
        : [];
      const body = JSON.stringify({ state: view.state, previews });
      if (body === this.setting("machineSent")) return;
      if (body !== this.setting("machineBody")) {
        this.put("machineBody", body);
        this.put("machineRevision", String(Number(this.setting("machineRevision") ?? 0) + 1));
      }
      try {
        await this.actors.org().acceptMachine({ machine, revision: Number(this.setting("machineRevision")), state: view.state, previews });
        this.put("machineSent", body);
      } catch (error) {
        console.warn(JSON.stringify({ level: "warn", event: "computer.machine_publish_failed", message: errorText(error) }));
        await this.schedule("machine", Date.now() + MACHINE_RETRY_MS);
      }
    } catch (error) {
      console.warn(JSON.stringify({ level: "warn", event: "computer.machine_publish_failed", message: errorText(error) }));
    }
  }

  /**
   * The Slack actor's commands that are this Computer's: `!secret`, `!var`, `!claude`, `!codex` and a
   * connection grant. The existing handlers answer in Slack themselves (ephemerals, modals): `reply` is empty.
   */
  async command(p: Principal, c: Parameters<ComputerRpc["command"]>[1]): Promise<{ reply: string; member?: string }> {
    this.bind(p.org);
    // A linked person's subject is their member id; from Slack, the credential still names the Slack user.
    const slackUser = (id: string) => (id.startsWith("slack:") ? id.slice(id.lastIndexOf(":") + 1) : undefined);
    const userId = slackUser(p.credential.id) ?? slackUser(p.subject) ?? linkedSlackUser(this.access, p.subject, this.userOf);
    if (!userId) return { reply: "This command works from Slack." };
    const row = c.sessionId
      ? [...this.ctx.storage.sql.exec<{ key: string; channelId: string; threadTs: string; ownerId: string | null }>(
          "SELECT runner_key AS key, channel_id AS channelId, thread_ts AS threadTs, owner_id AS ownerId FROM sessions WHERE session_id = ?",
          c.sessionId,
        )][0]
      : undefined;
    // Where the handlers answer: the command's channel, the session's thread, else the person (a direct message).
    const channelId = c.channelId ?? (row?.channelId || userId);
    const threadTs = c.threadTs ?? (row?.threadTs || undefined);
    const here = { userId, channelId, ...(threadTs ? { threadTs } : {}) };
    const ctx = { ...here, ...(row?.ownerId ? { session: { key: row.key, ownerId: row.ownerId } } : {}) };
    if (c.name === "grant") {
      if (c.triggerId) await this.connections.open(c.args, c.triggerId, here);
      return { reply: "" };
    }
    if (c.name === "connections") {
      await this.connections.list(here);
      return { reply: "" };
    }
    const text = `!${c.name} ${c.args}`.trim();
    const slack = this.access.slack;
    if (c.name === "secret") {
      const command = parseSecretCommand(text);
      if (command) await this.secrets.command(command, ctx);
    } else if (c.name === "var") {
      const command = parseVariableCommand(text);
      if (command) await this.secrets.variableCommand(command, ctx, text);
    } else if (c.name === "link") {
      const command = parseLinkCommand(text);
      if (command && slack) await slack.link.command(command, here);
      const member = this.access.agents.linkOfSlack(userId);
      // Work 080: once linked, their Slack-owned connections move to their dashboard user.
      if (member) await this.connections.adopt(userId);
      return { reply: "", ...(member ? { member } : {}) };
    } else if (c.name === "claude") {
      const command = parseClaudeCommand(text);
      if (command && slack) await this.withSeats(slack.claude.command(command, ctx));
    } else {
      const command = parseCodexCommand(text);
      if (command && slack) await this.withSeats(slack.codex.command(command, ctx));
    }
    return { reply: "" };
  }

  /** Spec 43.1: what the Slack actor carries over, once: the install's settings (the bot token sealed, as stored), the people and their links. */
  async slackCarry(): Promise<SlackCarry> {
    const settings = Object.fromEntries(SLACK_SETTINGS.flatMap((key) => {
      const value = this.setting(key);
      return value === undefined ? [] : [[key, value]];
    }));
    const people = [...this.ctx.storage.sql.exec<SlackCarry["people"][number]>("SELECT slack_user_id, dir, git_name, git_email, updated_at FROM people ORDER BY slack_user_id")];
    const links = people.flatMap((row) => {
      const member = this.access.agents.linkOfSlack(row.slack_user_id);
      return member ? [{ slackUser: row.slack_user_id, member }] : [];
    });
    return { settings, people, links };
  }

  async record(lost: Parameters<ComputerRpc["record"]>[0]): Promise<string | undefined> {
    return this.api.record(lost);
  }

  async slackThreadRan(key: string): Promise<boolean> {
    return this.api.rowByKey(key)?.originType === "slack";
  }

  async accessCarry(): Promise<AccessCarry> {
    const accessDefault = this.setting("accessDefault");
    const apiAccessDefault = this.setting("apiAccessDefault");
    return {
      accessDefault: accessDefault === "open" || accessDefault === "owner" ? accessDefault : null,
      apiAccessDefault: apiAccessDefault === "owner" || apiAccessDefault === "org" ? apiAccessDefault : null,
    };
  }

  /** A store's `schedule(at)` for one alarm purpose: `at` arms it, null disarms it. */
  private purposeScheduler(purpose: AlarmPurpose): (at: number | null) => Promise<void> {
    return async (at) => {
      if (at === null) this.ctx.storage.sql.exec("DELETE FROM alarms WHERE purpose = ?", purpose);
      else await this.schedule(purpose, at);
    };
  }

  private async schedule(purpose: AlarmPurpose, at: number): Promise<void> {
    setAlarmRow(this.ctx.storage.sql, purpose, at);
    await this.armAlarm();
  }

  private async armAlarm(): Promise<void> {
    // No read of the platform's alarm first: a wait between the row and `setAlarm` is a moment an
    // instance can be lost in with the row stored and nothing armed for it. The rows are the truth.
    const next = nextAlarm(this.ctx.storage.sql);
    if (next !== null) await this.setAlarmAt(next);
  }

  /**
   * The one place the platform's alarm is set. A stored time that is due, or is zero or less (which
   * the platform refuses, failing whoever asked), means "now": the alarm runs a moment from here.
   */
  private async setAlarmAt(at: number): Promise<void> {
    await this.ctx.storage.setAlarm(Math.max(at, Date.now() + 1));
  }

  override async alarm(): Promise<void> {
    const now = Date.now();
    const sql = this.ctx.storage.sql;
    // A due purpose is claimed, not deleted (alarm-claims.ts): its row goes when its handler has returned, so an
    // instance lost in a handler leaves the purpose owed. `owed` is claimed by the shared module below, in its own table.
    const handlers: Partial<Record<AlarmPurpose, () => unknown>> = {
      lifecycle: async () => {
        const before = this.lifecycle.row()?.state;
        await this.lifecycle.tick();
        this.noteUnpaidPark(before);
        // A burst machine's VM just gone: its last minutes are reported now, not at the next report.
        if (this.setting("machineAwake") && asleep(this.lifecycle.row()?.state as ComputerState | undefined)) await this.schedule("machine-minutes", Date.now());
        // A wake that failed for good (spec 36.3): the waiting entries are reported, not kept.
        if (this.lifecycle.row()?.state === "failed" && this.api.owes()) await this.api.wakeFailed();
        this.api.lostWithMachine();
      },
      idle: () => this.idleCheck(),
      pool: async () => {
        const next = await this.poolTable().refill();
        if (next !== null) await this.schedule("pool", next);
      },
      assign: () => this.assignCheck(),
      model: () => this.withSeats(this.access.models.expire()),
      agent: () => this.access.agents.expire(),
      recover: () => this.api.recoverTick(),
      dial: () => this.dialCheck(),
      fallback: () => this.fallbackRecovered(),
      "org-codex": () => this.access.orgCodex?.expire(),
      machines: () => this.machinesCheck(),
      "machine-minutes": () => this.machineMinutes(),
    };
    // Periodic, idempotent and unordered against the queue: run after it, off the alarm's path.
    const apart: Partial<Record<AlarmPurpose, () => unknown>> = { billing: () => this.billingTick(), size: () => this.reconcileSize() };
    // A row with no handler here (a retired purpose, or a later version's after a rollback) is dropped when due,
    // as it always was: claimed, nothing would ever end its claim, and the alarm would come back for it for ever.
    const due = claimDue(sql, now, {
      skip: (purpose) => purpose === OWED_PURPOSE,
      unhandled: (purpose) => !Object.hasOwn(handlers, purpose) && !Object.hasOwn(apart, purpose),
      running: (purpose) => this.alarmRunning.has(purpose),
    }) as AlarmPurpose[];
    const owedDue = [...sql.exec("SELECT 1 FROM alarms WHERE purpose = ? AND at <= ?", OWED_PURPOSE, now)].length > 0;
    const log = (purpose: AlarmPurpose, error: unknown, retry: { attempt: number; retryInMs: number } | null = null) =>
      console.error(JSON.stringify({ level: "error", event: "computer.alarm_failed", purpose, message: errorText(error), ...(retry ? { attempt: retry.attempt, retry_in_ms: retry.retryInMs } : {}) }));
    // The owed drains and billing notices: one session's held delivery holds no other purpose. Claimed here, before
    // anything below is waited for, so an instance lost during another purpose leaves `owed` armed.
    // Whether a host is usable as the drains start, and what is held in memory (restart-loop diagnosis).
    if (owedDue) this.diagnose("computer.owed_alarm", { host_usable: this.socket() !== undefined, owed_groups: owed.groups(this.store).length, owed_rows: this.store.exec<{ n: number }>("SELECT COUNT(*) AS n FROM _owed")[0]?.n ?? 0, ...this.api.inFlight() });
    if (owedDue) this.ctx.waitUntil(alarms.run(this.store, now, { [OWED_PURPOSE]: () => this.api.runOwed() }, (_purpose, error) => log(OWED_PURPOSE, error)));
    // The alarm that brought us here is spent. The claims' recovery deadline and what is not due yet are armed now,
    // in the step that claimed, not after the purposes below: an instance lost in one of them leaves an alarm set.
    const armFailed = (error: unknown) => console.error(JSON.stringify({ level: "error", event: "computer.alarm_arm_failed", message: errorText(error) }));
    void this.armAlarm().catch(armFailed);
    /** Runs one claimed purpose to its end: done, or due again later with the attempt logged. Never rejects. */
    const run = async (purpose: AlarmPurpose, handler: () => unknown): Promise<void> => {
      this.alarmRunning.add(purpose);
      try {
        await handler();
        done(sql, purpose);
      } catch (error) {
        log(purpose, error, failed(sql, purpose, Date.now()));
      } finally {
        this.alarmRunning.delete(purpose);
      }
    };
    for (const purpose of due) {
      const handler = handlers[purpose];
      if (handler) await run(purpose, handler);
    }
    // Their claims end when they do, and the alarm is armed again then for whatever that left. One that never
    // settles holds its purpose for as long as this instance lives (as `billingRun` and `reconciling` always did),
    // and its claim's renewal is logged every RECOVER_MS (`computer.alarm_held`).
    for (const purpose of due) {
      const handler = apart[purpose];
      if (handler) this.ctx.waitUntil(run(purpose, handler).then(() => this.armAlarm()).catch(armFailed));
    }
    // Tracks and threads: Org hears a changed state or preview list.
    this.ctx.waitUntil(this.publishMachine());
    // A ready computer is always being watched for idleness (pool computers never park).
    const row = this.lifecycle.row();
    if (row?.state === "ready" && !isPoolId(row.organizationId) && !selfManagedVms(this.env) && ![...this.ctx.storage.sql.exec("SELECT 1 FROM alarms WHERE purpose = 'idle'")].length) {
      this.ctx.storage.sql.exec("INSERT INTO alarms (purpose, at) VALUES ('idle', ?)", Date.now() + 15 * 60_000);
    }
    // A ready machine with no host is waited for, for a bound (`dialCheck`).
    if (row?.state === "ready" && !isPoolId(row.organizationId) && !selfManagedVms(this.env) && this.socket() === undefined) {
      if (!this.setting("hostAwaitedAt")) this.put("hostAwaitedAt", String(Date.now()));
      this.ctx.storage.sql.exec("INSERT OR IGNORE INTO alarms (purpose, at) VALUES ('dial', ?)", Number(this.setting("hostAwaitedAt")) + HOST_DIAL_MS);
    } else if (this.setting("hostAwaitedAt")) {
      this.hostDialed();
    }
    const next = nextAlarm(sql);
    if (next !== null) await this.setAlarmAt(next);
  }

  /**
   * The bound on a start: a machine `ready` for HOST_DIAL_MS with no host connected (its bootstrap
   * failed, or its host died) is a failed start. Its VM goes and, while a session waits for it, is
   * built again from its disks; after HOST_DIAL_REBUILDS rebuilds in a row with no dial the waiting
   * entries are reported `computer_unavailable` and the machine stays parked until the next drain wakes it.
   */
  private async dialCheck(): Promise<void> {
    const row = this.lifecycle.row();
    if (row?.state !== "ready" || isPoolId(row.organizationId) || selfManagedVms(this.env)) return;
    if (this.socket() !== undefined) return this.hostDialed(true);
    // Since when it is waited for, stored: an alarm run early changes nothing.
    const since = Number(this.setting("hostAwaitedAt") ?? Date.now());
    if (Date.now() < since + HOST_DIAL_MS) return;
    const misses = Number(this.setting("dialMisses") ?? 0) + 1;
    const rebuild = misses <= HOST_DIAL_REBUILDS && this.api.owes();
    console.error(JSON.stringify({ level: "error", event: "computer.host_never_dialed", accountId: row.organizationId, misses, rebuild }));
    if (!(await this.lifecycle.park())) return;
    this.hostDialed();
    if (rebuild) {
      this.put("dialMisses", String(misses));
      await this.wakeComputer();
      return;
    }
    this.ctx.storage.sql.exec("DELETE FROM settings WHERE key = 'dialMisses'");
    if (this.api.owes()) await this.api.wakeFailed();
  }

  /**
   * A ready machine's host left: the bound on its return runs from now. Left to the next alarm it began up
   * to 15 minutes late, or from an earlier absence's time, and a turn on a dead machine stays open for as long.
   */
  private async hostLeft(): Promise<void> {
    const row = this.lifecycle.row();
    if (row?.state !== "ready" || isPoolId(row.organizationId) || selfManagedVms(this.env)) return;
    this.put("hostAwaitedAt", String(Date.now()));
    await this.schedule("dial", Date.now() + HOST_DIAL_MS);
  }

  /** The wait for the host is over: it dialed (`met`: the rebuilds in a row start again), or the machine is not ready any more. */
  private hostDialed(met = false): void {
    this.ctx.storage.sql.exec("DELETE FROM alarms WHERE purpose = 'dial'");
    this.ctx.storage.sql.exec(met ? "DELETE FROM settings WHERE key IN ('hostAwaitedAt', 'dialMisses')" : "DELETE FROM settings WHERE key = 'hostAwaitedAt'");
  }

  // ------------------------------------------------------------------ plan and parking

  private async plan(fresh = false): Promise<ComputerPlan> {
    const { plan, known } = await this.knownPlan(fresh);
    return known ? plan : ((this.setting("plan") as ComputerPlan | undefined) ?? plan);
  }

  /** The plan, whether billing said so, and the usage plan (fresh within PLAN_TTL_MS, or just asked). */
  private async knownPlan(fresh = false): Promise<ResolvedPlan> {
    const checkedAt = Number(this.setting("planCheckedAt") ?? 0);
    const cached = this.setting("plan") as ComputerPlan | undefined;
    if (!fresh && cached && Date.now() - checkedAt < PLAN_TTL_MS) {
      const haltedAt = this.setting("haltedAt");
      const trialEndsAt = this.setting("trialEndsAt");
      return {
        plan: cached,
        known: true,
        usagePlan: (this.setting("usagePlan") as UsagePlan | undefined) ?? null,
        haltedAt: haltedAt ? Number(haltedAt) : null,
        trialEndsAt: trialEndsAt ? Number(trialEndsAt) : null,
      };
    }
    const resolved = await resolvePlan(this.env.OPENCOMPUTER_BILLING, this.accountId());
    if (!resolved.known) return resolved;
    // The host's managed route follows the plan (managedModel): a refusal while free, the real route once paid.
    // A host connected before either was sent gets its credentials again, once per change.
    const routedAs = this.setting("managedRoutePlan");
    // Work 168: CI is on only on Max, so a change of usage plan is the host's marker again.
    if ((this.setting("usagePlan") ?? null) !== (resolved.usagePlan ?? null) && this.ci.speaksCi()) this.ctx.waitUntil(this.syncCiMarker());
    this.put("plan", resolved.plan);
    if (resolved.usagePlan) this.put("usagePlan", resolved.usagePlan);
    else this.remove("usagePlan");
    if (resolved.haltedAt !== null) this.put("haltedAt", String(resolved.haltedAt));
    else this.remove("haltedAt");
    if (resolved.trialEndsAt !== null) this.put("trialEndsAt", String(resolved.trialEndsAt));
    else this.remove("trialEndsAt");
    this.put("planCheckedAt", String(Date.now()));
    if (this.socket() && routedAs !== resolved.plan && (resolved.plan === "free" || routedAs === "free")) {
      this.put("managedRoutePlan", resolved.plan);
      this.ctx.waitUntil(this.hostCredentials().then((frame) => void this.send({ t: "credentials", ...frame })));
    }
    return resolved;
  }

  /**
   * The VM size the organization's usage plan wants ("max": COMPUTER_MAX_SIZE;
   * Pro and free: the default). Null when the usage plan is unknown (billing
   * cannot answer, or predates `usagePlan`): a computer is never resized on a
   * guess, it keeps the size it has.
   */
  private async desiredSize(fresh = false): Promise<string | null> {
    const { known, usagePlan } = await this.knownPlan(fresh);
    const tier = known ? sizeTier(usagePlan) : null;
    return tier ? sizeFor(this.env, tier) : null;
  }

  /**
   * Sessions working. The `dispatches` table is no longer written: rows an
   * older deploy left `pending` or `sent` would hold the computer busy forever.
   */
  private workload(): { busySessions: number } {
    const count = (query: string) => [...this.ctx.storage.sql.exec<{ n: number }>(query)][0]?.n ?? 0;
    // Work 168: CI jobs running here (the CI queue's lease) count as one busy session: no park, no resize under them.
    const ci = Number(this.setting("ciBusyUntil") ?? 0) > Date.now() ? 1 : 0;
    return {
      // Work 084: a session whose subagents still run is working, even with its turn over.
      busySessions: count("SELECT COUNT(*) AS n FROM sessions WHERE status IN ('starting', 'busy') OR subagents > 0") + ci,
    };
  }

  // ------------------------------------------------------------------ CI runners (work 168)

  async ciPrepare(wake: boolean): Promise<CiReadiness> {
    const host = this.ci.hostProtocol();
    if (host !== undefined) {
      if (this.ci.speaksCi()) return { state: "ready" };
      return { state: "unavailable", reason: `the computer's host speaks protocol ${String(host)}; CI needs 7 (it updates itself)` };
    }
    const row = this.lifecycle.row();
    const asleep = !row || row.state === "deleted" || row.state === "failed" || row.state === "parked" || row.state === "parking";
    if (!wake) return asleep ? { state: "asleep" } : { state: "waking" };
    if (asleep && (await this.needsSubscription())) return { state: "unavailable", reason: "the computer does not wake for this organization" };
    await this.wakeForApi();
    return { state: "waking" };
  }

  async ciAsk(req: CiAsk): Promise<CiAnswer> {
    const answer = await this.ci.ask(req);
    if (req.t === "ci-assign" && answer.ok) this.noteActivity();
    return answer;
  }

  async ciLease(until: number): Promise<void> {
    if (until > Date.now()) {
      this.put("ciBusyUntil", String(until));
      this.noteActivity();
    } else {
      this.remove("ciBusyUntil");
    }
  }

  /** The host's CI marker: on while the organization turned CI on and is on Max. An unknown plan changes nothing. Never throws. */
  private async syncCiMarker(known?: OrgCiSettings): Promise<void> {
    if (!this.ci.speaksCi() || isPoolId(this.setting("accountId") ?? "")) return;
    try {
      const settings = known ?? (await this.actors.org().ciSettings());
      const plan = await this.knownPlan();
      if (!plan.known) return;
      const on = settings.enabled && plan.usagePlan === "max";
      this.ci.marker(on);
      // CI's own disk at LUN 1, asked for once; turning CI off keeps it (it holds only a cache).
      if (on && this.lifecycle.needsCiDisk()) {
        const reply = await this.lifecycle.enableCiDisk();
        if (reply.status >= 300) console.warn(JSON.stringify({ level: "warn", event: "computer.ci_disk_refused", status: reply.status, error: reply.error }));
      }
    } catch (error) {
      console.warn(JSON.stringify({ level: "warn", event: "computer.ci_marker_failed", message: errorText(error) }));
    }
  }

  /**
   * The computer follows its plan's size (2026-10-13): everyone
   * claims the warm pool's (default) size, and a "max" organization's computer
   * grows to COMPUTER_MAX_SIZE as soon as it is ready, connected and doing
   * nothing (no starting or busy session, no running subagents):
   * a resize restarts the VM. Upsizes only; a downsize waits for the next
   * park and wake (wake builds the VM on the plan's size), so nobody's
   * running computer shrinks under them. An unknown plan resizes nothing.
   * Runs after a claim, on hello, on the idle check (paid computers are
   * checked every park interval, so a plan change is noticed), and again every
   * SIZE_RECHECK_MS while an upsize waits.
   */
  private reconcileSize(): Promise<void> {
    if (this.reconciling) {
      // The run in flight may have read the row already: one more look after it.
      this.reconcileAgain = true;
      return this.reconciling;
    }
    this.reconciling = (async () => {
      do {
        this.reconcileAgain = false;
        await this.reconcileSizeOnce();
      } while (this.reconcileAgain);
    })().finally(() => {
      this.reconciling = undefined;
    });
    return this.reconciling;
  }

  private async reconcileSizeOnce(): Promise<void> {
    const row = this.lifecycle.row();
    // Self-managed VMs (work 105): the operator sizes them.
    if (!row || isPoolId(row.organizationId) || row.state !== "ready" || selfManagedVms(this.env)) return;
    const desired = await this.desiredSize();
    if (!desired || desired === row.size) return;
    if (sizeShape(desired).vcpus <= sizeShape(row.size).vcpus) return;
    const { busySessions } = this.workload();
    // Tags still `pool` (just claimed): the platform resizes only the organization's VM.
    if (!this.socket() || busySessions > 0 || row.tagsPending) {
      await this.schedule("size", Date.now() + SIZE_RECHECK_MS);
      return;
    }
    const reply = await this.lifecycle.resize(desired);
    const event = reply.status >= 400 ? "computer.resize_failed" : "computer.resizing";
    console.log(
      JSON.stringify({ level: reply.status >= 400 ? "error" : "info", event, accountId: row.organizationId, status: reply.status, ...(reply.error ? { message: reply.error } : {}) }),
    );
  }

  /** Wakes a parked computer on the size its plan wants (the plan unknown: the size it had). A trial with no plan connected stays parked. */
  private async wakeComputer(): Promise<boolean> {
    if (await this.needsSubscription()) return false;
    return this.lifecycle.wake((await this.desiredSize()) ?? undefined);
  }

  /**
   * A free organization (a trial) with no Claude or ChatGPT plan connected (2026-12-01): no VM is created,
   * woken or kept on for it, and its turns are refused before anything wakes the machine. Paid, unknown
   * (billing that cannot answer) or a pool slot: false. The subscriptions are the overlay's table
   * (model-subscriptions-store.ts); a build without it has none connected.
   */
  private async needsSubscription(fresh = false): Promise<boolean> {
    if (isPoolId(this.setting("accountId") ?? "")) return false;
    const { plan, known } = await this.knownPlan(fresh);
    if (!known || plan !== "free") return false;
    if (await this.fallbacks.any()) return false;
    const sql = this.ctx.storage.sql;
    if (![...sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'model_subscriptions'")].length) return true;
    return ![...sql.exec("SELECT 1 FROM model_subscriptions LIMIT 1")].length;
  }

  private async idleCheck(): Promise<void> {
    // An extra machine (work 224) sleeps only when the first machine's Computer, which holds its host, has had every
    // thread on it captured (machinesCheck): never on its own clock, which cannot see its sessions or its host.
    if (this.extraMachine()) return;
    const row = this.lifecycle.row();
    // Self-managed VMs (work 105) never park: the operator stops and starts them.
    if (!row || selfManagedVms(this.env)) return;
    await this.reconcileSize();
    const pool = isPoolId(row.organizationId);
    const plan = pool ? "free" : await this.plan();
    const unpaid = plan === "paid" && row.state === "ready" ? await this.unpaidCheck() : null;
    // A free organization's trial keeps its computer on; once billing refuses it, the VM goes (work 092).
    // Asked fresh, not from the 10-minute cache, so a halt parks within TRIAL_RECHECK_MS.
    const { trialEndsAt, haltedAt } = plan === "free" && !pool ? await this.knownPlan(true) : { trialEndsAt: null, haltedAt: null };
    // A trial with no plan connected parks as a halted one does: once nothing runs.
    const unconnected = plan === "free" && !pool && (await this.needsSubscription());
    const decision = parkingDecision({
      plan,
      unpaid: unpaid !== null,
      trialEndsAt,
      halted: haltedAt !== null || unconnected,
      pool,
      // Re-read: the reconcile may have started a resize.
      state: this.lifecycle.row()?.state ?? row.state,
      hostConnected: this.socket() !== undefined,
      ...this.workload(),
      lastActivityAt: Number(this.setting("lastActivityAt") ?? row.updatedAt),
      now: Date.now(),
      idleMs: idleParkMs(this.env.COMPUTER_PARK_AFTER_MINUTES),
    });
    if (decision.park) {
      console.log(JSON.stringify({ level: "info", event: "computer.parking", accountId: row.organizationId, ...(unpaid !== null ? { unpaid: true } : {}), ...(haltedAt !== null ? { halted: true } : {}) }));
      // billing.vm_terminated waits for the VM to be gone (noteUnpaidPark, after the lifecycle's teardown).
      if ((await this.lifecycle.park()) && unpaid !== null) this.put("unpaidParking", String(unpaid));
    } else if (decision.recheckAt !== null) {
      await this.schedule("idle", decision.recheckAt);
    }
  }

  /**
   * Work 086, unpaid computers (parking.ts unpaidStage), for a ready paid
   * computer: warns the installer on day 6 and answers when the halt began
   * once the VM may go (null: not yet). Parking is decided on billing's
   * answer now, never on the cached plan, so a payment a minute ago keeps the
   * VM. COMPUTER_UNPAID_TERMINATION=on acts; anything else only logs what it
   * would do.
   */
  private async unpaidCheck(): Promise<number | null> {
    const now = Date.now();
    const warned = this.setting("unpaidWarnedAt");
    const warnedAt = warned ? Number(warned) : null;
    let { haltedAt } = await this.knownPlan();
    let stage = unpaidStage({ haltedAt, warnedAt, now });
    if (stage === "park") {
      ({ haltedAt } = await this.knownPlan(true));
      stage = unpaidStage({ haltedAt, warnedAt, now });
    }
    if (haltedAt === null || (stage !== "warn" && stage !== "park")) return null;
    const act = this.env.COMPUTER_UNPAID_TERMINATION === "on";
    const log = { accountId: this.setting("accountId"), haltedAt: new Date(haltedAt).toISOString(), dryRun: !act };
    if (stage === "park") {
      console.log(JSON.stringify({ level: "info", event: "computer.unpaid_park", ...log }));
      return act ? haltedAt : null;
    }
    // Warn: a DM to whoever installed the Slack app; nobody known, the warning is skipped and the clock still runs.
    // A known installer the DM did not reach is warned again on the next check; the VM stays until one gets through.
    const installer = this.setting("slackInstallerUserId");
    const reachable = Boolean(installer && this.setting("slackTeamId"));
    const sent = act && reachable ? await this.directMessage(installer!, unpaidWarning(publicOrigin(this.env))) : false;
    console.log(JSON.stringify({ level: "info", event: "computer.unpaid_warning", ...log, installer: installer !== undefined, sent }));
    if (act && unpaidWarningGiven({ reachable, sent })) this.put("unpaidWarnedAt", String(now));
    return null;
  }

  /**
   * After a lifecycle step: an unpaid park (idleCheck) that has deleted the
   * VM and NIC (parked, or straight on to waking) emits billing.vm_terminated,
   * once per halt (a computer woken again while unpaid parks again without a
   * second event). A park that failed or was overtaken emits nothing.
   */
  private noteUnpaidPark(before: string | undefined): void {
    const pending = this.setting("unpaidParking");
    if (!pending) return;
    const after = this.lifecycle.row()?.state;
    if (before === "parking" && after === "parking") return;
    this.remove("unpaidParking");
    if (before !== "parking" || (after !== "parked" && after !== "waking")) return;
    if (this.setting("unpaidParkedFor") === pending) return;
    this.put("unpaidParkedFor", pending);
    this.telemetry.vmTerminated(daysUnpaid(Number(pending), Date.now()));
  }

  // ------------------------------------------------------------------ runtime billing (billing.ts)

  /** Checkpoints long pieces, closes what no connected host can vouch for, delivers what is due. One at a time. */
  private billingTick(): Promise<void> {
    this.billingRun ??= this.billingTickOnce().finally(() => {
      this.billingRun = undefined;
    });
    return this.billingRun;
  }

  private async billingTickOnce(): Promise<void> {
    const now = Date.now();
    // A host that vanished without a close (half-open socket, evicted
    // object) bills at most one more checkpoint.
    if (!this.socket()) this.billing.closeAll("host_disconnected", now);
    else this.billing.checkpoint(now);
    await this.billing.deliver(now);
    await this.scheduleBilling();
  }

  private async scheduleBilling(): Promise<void> {
    const next = this.billing.nextDueAt();
    if (next === null) this.ctx.storage.sql.exec("DELETE FROM alarms WHERE purpose = 'billing'");
    else await this.schedule("billing", Math.max(next, Date.now()));
  }

  /** Segments closed on a session's report or the host leaving, for operators and tests. */
  runtimeSegments() {
    return this.billing.segments();
  }

  // ------------------------------------------------------------------ dashboard (routes.ts)

  /** `userId`: the dashboard user asking, for their `agent` block (work 081); none, no block. */
  async overview(accountId: string, userId?: string): Promise<ComputerOverview> {
    this.bind(accountId);
    if (userId) await this.noteDashboardUser(userId);
    this.kickPool();
    // The link is the Slack actor's: what it last told this object, or this object's own until it has.
    const seen = this.setting("slackSeen");
    const teamId = seen ? this.setting("slackLinked") : this.setting("slackBotToken") ? this.setting("slackTeamId") : undefined;
    const teamName = seen ? this.setting("slackNameSeen") : this.setting("slackTeamName");
    const botUserId = seen ? this.setting("slackBotSeen") : this.setting("slackBotUserId");
    return {
      computer: this.lifecycle.view(),
      slack:
        teamId
          ? { installed: true, teamId, ...(teamName ? { teamName } : {}), ...(botUserId ? { botUserId } : {}) }
          : { installed: false },
      plan: await this.plan(),
      ...(userId ? { agent: this.access.agents.view(userId) } : {}),
    };
  }

  // ------------------------------------------------------------------ the person's agent (routes.ts, work 081)

  async agentClaudePlans(accountId: string, userId: string, add: boolean, input: Record<string, unknown>): Promise<ConnectResult | CodexConnectResult> {
    this.bind(accountId);
    await this.noteDashboardUser(userId);
    const { agents } = this.access;
    if (!agents.addClaudePlan || !agents.editClaudePlan) {
      return { ok: false, status: 404, code: "plans_unavailable", message: "Multiple Claude plans are unavailable." };
    }
    return add ? agents.addClaudePlan(userId, input.token, input.label, input.replaceId) : agents.editClaudePlan(userId, input);
  }

  async agentConnect(accountId: string, userId: string, token: unknown): Promise<ConnectResult> {
    this.bind(accountId);
    await this.noteDashboardUser(userId);
    return this.withSeats(this.access.agents.connect(userId, token));
  }

  async agentDisconnect(accountId: string, userId: string): Promise<void> {
    this.bind(accountId);
    await this.noteDashboardUser(userId);
    await this.withSeats(this.access.agents.disconnect(userId));
  }

  /** PUT /v1/computer/agent/codex (work 082): the Codex CLI's auth.json. */
  async agentConnectCodex(accountId: string, userId: string, authJson: unknown): Promise<CodexConnectResult> {
    this.bind(accountId);
    await this.noteDashboardUser(userId);
    return this.withSeats(this.access.agents.connectCodex(userId, authJson));
  }

  async agentDisconnectCodex(accountId: string, userId: string): Promise<void> {
    this.bind(accountId);
    await this.noteDashboardUser(userId);
    await this.withSeats(this.access.agents.disconnectCodex(userId));
  }

  async agentResume(accountId: string, userId: string): Promise<AgentView> {
    this.bind(accountId);
    await this.noteDashboardUser(userId);
    return this.withSeats(this.access.agents.resume(userId));
  }

  agentChoose(accountId: string, userId: string, choice: AgentChoice): AgentView {
    this.bind(accountId);
    // Synchronous for its callers; the record lands once the member id is hashed.
    this.ctx.waitUntil(this.noteDashboardUser(userId));
    this.access.agents.setChoice(userId, choice);
    return this.access.agents.view(userId);
  }

  /**
   * POST /v1/computer/agent/connect-code (work 082, CLI connect): a code for
   * `userId`, replacing theirs. `link` (work 083) only while Slack is
   * installed and they have no Slack half; then a connect code is refused,
   * as their PUTs are (they link first, or connect from Slack).
   */
  /** Work 080: the dashboard's Connect page opened a link minted in Slack. */
  async connectionLinkView(
    accountId: string,
    userId: string,
    email: string | undefined,
    token: string,
  ): Promise<{ ok: true; view: LinkView } | { ok: false; status: number; error: string }> {
    this.bind(accountId);
    const r = await this.connections.linkView(token, userId, email);
    return r.ok ? { ok: true, view: r.value } : r;
  }

  /** Work 080, Slack-native: a Connect link opened with no sign-in; what to connect, as whom. */
  async connectionSlackStart(
    accountId: string,
    token: string,
  ): Promise<{ ok: true; connect: SlackConnect } | { ok: false; status: number; error: string }> {
    // The organization comes from the link's URL: never bind an object to it, only answer when it is this one's.
    if (this.setting("accountId") !== accountId) return { ok: false, status: 404, error: "This link has expired or was used. Click Grant in the thread again for a new one." };
    const r = await this.connections.slackConnectStart(token);
    return r.ok ? { ok: true, connect: r.value } : r;
  }

  /** Work 080, Slack-native: the connection the link's OAuth will confirm. */
  async connectionSlackPending(accountId: string, token: string, connectionId: string): Promise<void> {
    if (this.setting("accountId") !== accountId) return;
    await this.connections.slackConnectPending(token, connectionId);
  }

  /** Work 080, Slack-native: the provider confirmed a connection; grant it when a Connect link started it. */
  async connectionSlackConnected(accountId: string, connectionId: string): Promise<boolean> {
    if (this.setting("accountId") !== accountId) return false;
    const r = await this.connections.slackConnected(connectionId);
    if (!r) return false;
    this.ctx.waitUntil(r.after().catch((error) => console.error("computer.connection_followup_failed", errorText(error))));
    return true;
  }

  /** Work 080: the Connect page grants; the thread hears of it and the session that asked continues. */
  async connectionLinkGrant(
    accountId: string,
    userId: string,
    email: string | undefined,
    token: string,
    connectionId: string,
    scope: GrantScope,
  ): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
    this.bind(accountId);
    const r = await this.connections.linkGrant(token, userId, email, connectionId, scope);
    if (!r.ok) return r;
    this.ctx.waitUntil(r.value.after().catch((error) => console.error("computer.connection_followup_failed", errorText(error))));
    return { ok: true };
  }

  async agentConnectCode(
    accountId: string,
    userId: string,
    purpose: ConnectCodePurpose = "connect",
  ): Promise<MintResult> {
    this.bind(accountId);
    await this.noteDashboardUser(userId);
    const unlinked = this.access.agents.needsLink(userId);
    if (purpose === "link" && !unlinked) return { ok: false, ...AGENT_ERRORS.linkNotNeeded };
    if (purpose === "connect" && unlinked) return { ok: false, ...AGENT_ERRORS.connectInSlack };
    return this.access.codes.mint({ dashboard: userId }, "dashboard", purpose);
  }

  /**
   * POST /v1/computer/model-fallbacks/{provider}/connect-code (admins): a code whose `model connect` login
   * becomes the organization's next fallback of `provider`, named `label`. Separate from the admin's own
   * connect code. Refused where codes can't add fallbacks (the public build).
   */
  async orgFallbackConnectCode(
    accountId: string,
    admin: boolean,
    userId: string,
    provider: OrgKeyProvider,
    label: unknown,
    addedBy?: string,
  ): Promise<MintResult | OrgFallbackRefusal> {
    if (!admin) return { ok: false, ...ORG_MODEL_KEY_ERRORS.forbidden };
    this.bind(accountId);
    const mint = this.access.codes.mintOrgFallback;
    if (!mint) return { ok: false, ...ORG_MODEL_KEY_ERRORS.connectUnavailable };
    const checked = await this.fallbacks.nextLabel(provider, "subscription", label);
    if (!checked.ok) return checked;
    return mint.call(this.access.codes, userId, { provider, label: checked.label, ...(addedBy ? { addedBy } : {}) });
  }

  /** Whether subscriptions can be added as fallbacks by a connect code here (GET /v1/computer/model-fallbacks `connect`). */
  orgFallbackCodes(): boolean {
    return !!this.access.codes.mintOrgFallback;
  }

  /**
   * POST /v1/computer/agent/connect: a code's redemption. The route has only
   * the code's word that this is the organization: an object that isn't it
   * (never bound, or bound to another) refuses without binding.
   */
  async agentConnectWithCode(accountId: string, code: string, input: RedeemInput): Promise<RedeemResult> {
    if (this.setting("accountId") !== accountId) return this.access.codes.refuse("other_org", input.provider);
    return this.withSeats(this.access.codes.redeem(code, input));
  }

  // ------------------------------------------------------------------ connect code routing objects (`computer-connect-codes:<x>`)

  private codeIndex?: ConnectCodeIndex;
  private get connectCodeIndex(): ConnectCodeIndex {
    return (this.codeIndex ??= new ConnectCodeIndex(this.ctx.storage.sql));
  }

  /** Routes a connect code (by hash) to its organization until it expires. */
  indexConnectCode(hash: string, accountId: string, expiresAt: number): void {
    this.connectCodeIndex.put(hash, accountId, expiresAt);
  }

  /** The organization a live connect code (by hash) belongs to, or null. */
  connectCodeAccount(hash: string): string | null {
    return this.connectCodeIndex.accountOf(hash);
  }

  forgetConnectCode(hash: string): void {
    this.connectCodeIndex.forget(hash);
  }

  /** Another ComputerDurableObject by name: a routing object such as `computer-connect-codes:<x>`. */
  private computerObject(name: string): DurableObjectStub<ComputerDurableObject> {
    return besideHosts(this.env.COMPUTERS as unknown as DurableObjectNamespace<ComputerDurableObject>, name, this.env);
  }

  /**
   * Creates the computer if there is none, wakes a parked one, retries a
   * failed one. Callers: the Slack install (ensureComputerOnInstall), a Slack
   * message with no computer (ensureAwake, the safety net) and POST
   * /v1/computer (idempotent; the dashboard's retry and wake).
   */
  async ensureComputer(accountId: string): Promise<LifecycleReply> {
    this.bind(accountId);
    this.ensuring ??= this.ensureComputerOnce(accountId).finally(() => {
      this.ensuring = undefined;
    });
    return this.ensuring;
  }

  // ------------------------------------------------------------------ operator (edge /internal/computer/*, work 092)

  // ------------------------------------------------------------------ connection grants (edge, work 080)

  /**
   * Whom a computer key's connection grants are for: the live session it was
   * minted for and the person who owns it, as this gateway has them (without one,
   * the session reaches the grants for everyone). Null when the session is not live
   * here, so the key reaches nothing.
   */
  async grantAudience(sessionKey: string): Promise<ComputerGrantAudience | null> {
    // A key of tracks and threads is minted for the session's `cs_…` id: its runner's key is the row's.
    const runner = isSessionId(sessionKey)
      ? [...this.ctx.storage.sql.exec<{ key: string }>("SELECT runner_key AS key FROM sessions WHERE session_id = ?", sessionKey)][0]?.key
      : sessionKey;
    const key = this.liveSessionKey(runner);
    const names = runner ? this.grantNames(runner) : {};
    if (key) {
      const ownerId = this.runnerSession(key)!.ownerId;
      const member = this.access.agents.linkOfSlack(ownerId);
      return { sessionKey: key, ...names, ownerId, ...(member ? { ownerIds: [member] } : {}) };
    }
    // An app thread (work 080): its owner is a dashboard member, and their Slack user once `!link`ed.
    const row = runner ? this.apiGrantOwner(runner) : undefined;
    if (!row) return null;
    return { sessionKey: row.key, ...names, ...(row.ownerIds.length ? { ownerId: row.ownerIds[0]!, ownerIds: row.ownerIds } : {}) };
  }

  /** Their linked Slack user comes first, as a grant made in a thread names them (app-connections.ts). */
  async grantorNames(accountId: string, userId: string): Promise<string[]> {
    this.bind(accountId);
    const slack = this.access.agents.view(userId).linkedSlackUser?.id;
    return slack ? [slack, userId] : [userId];
  }

  async grantSubjects(subject: string): Promise<string[]> {
    return this.threadNames(subject);
  }

  private threadNames(subject: string): string[] {
    const row = this.api.row(subject) ?? this.api.rowByKey(subject);
    return row ? [...new Set([row.key, row.sessionId])] : [subject];
  }

  /** A live session started off Slack, and its owner's identities that user-scope grants name: none when none is known. */
  private apiGrantOwner(key: string): { key: string; ownerIds: string[] } | undefined {
    const row = [...this.ctx.storage.sql.exec<{ status: string; ownerId: string | null; ownerUserId: string | null }>(
      "SELECT status, owner_id AS ownerId, owner_user_id AS ownerUserId FROM sessions WHERE runner_key = ?",
      key,
    )][0];
    if (!row || (row.status !== "starting" && row.status !== "idle" && row.status !== "busy")) return undefined;
    const ownerIds = grantOwnerIds(row, (member) => this.userOf(member), (member) => linkedSlackUser(this.access, member, this.userOf));
    return { key, ownerIds };
  }

  /** The computer as an operator sees it: why it is up or parked, and when it is looked at next. Null: none. */
  async operatorStatus(accountId: string): Promise<OperatorComputerStatus | null> {
    this.bind(accountId);
    const row = this.lifecycle.row();
    if (!row || row.state === "deleted") return null;
    const { plan, known, usagePlan, trialEndsAt, haltedAt } = await this.knownPlan(true);
    const idleAt = [...this.ctx.storage.sql.exec<{ at: number }>("SELECT at FROM alarms WHERE purpose = 'idle'")][0]?.at;
    const iso = (ms: number | null | undefined) => (ms ? new Date(ms).toISOString() : null);
    const dead = await this.actors.org().dead().catch(() => null);
    return {
      accountId,
      state: row.state,
      hostConnected: this.socket() !== undefined,
      size: row.size,
      plan: known ? plan : null,
      usagePlan,
      trialEndsAt: iso(trialEndsAt),
      haltedAt: iso(haltedAt),
      lastActivityAt: iso(Number(this.setting("lastActivityAt") ?? row.updatedAt)),
      nextIdleCheckAt: iso(idleAt),
      slackTeamName: this.setting("slackTeamName") ?? null,
      storedBytes: this.ctx.storage.sql.databaseSize,
      failure: row.state === "failed" ? { code: row.failureCode, message: row.lastError, at: iso(row.updatedAt)! } : null,
      dead,
    };
  }

  /**
   * An operator wakes the computer (or retries a failed one) without the
   * customer asking: ensureComputer, as the dashboard's wake, then a fresh
   * idle window. What keeps it on afterwards is the plan (parking.ts). Never
   * creates a computer the organization does not have. Null: none.
   */
  async operatorWake(accountId: string): Promise<{ reply: LifecycleReply; status: OperatorComputerStatus } | null> {
    this.bind(accountId);
    const before = this.lifecycle.row();
    if (!before || before.state === "deleted") return null;
    const reply = await this.ensureComputer(accountId);
    if (reply.status < 400) this.noteActivity();
    console.log(
      JSON.stringify({ level: "info", event: "computer.operator_wake", accountId, from: before.state, status: reply.status, ...(reply.error ? { message: reply.error } : {}) }),
    );
    return { reply, status: (await this.operatorStatus(accountId))! };
  }

  private async ensureComputerOnce(accountId: string): Promise<LifecycleReply> {
    // A trial gets its computer once it connects a Claude or ChatGPT plan (or pays), not at signup.
    if (await this.needsSubscription(true)) return { status: 402, error: freePlanRefusal(publicOrigin(this.env)) };
    // A new computer on the usage plan's size; unknown, the default (never the bigger one on a guess).
    const size = (await this.desiredSize(true)) ?? sizeFor(this.env, "default");
    const row = this.lifecycle.row();
    if (row?.state === "parked" || row?.state === "parking") {
      await this.wakeComputer();
      this.noteActivity();
      return { status: 202 };
    }
    // An extra machine (work 224) is made for itself, under its own id: a pool computer is always a first machine.
    const machine = this.machineId();
    const reply =
      (machine === accountId ? await this.claimFromPool(accountId) : null) ??
      (await this.lifecycle.create(machine, { size, diskGiB: defaultDiskGiB(this.env) }));
    if (reply.status === 202) this.noteActivity();
    return reply;
  }

  // ------------------------------------------------------------------ warm pool: the organization's side

  /** The organization's main Computer, from an extra machine's (work 224). */
  private mainComputer(): DurableObjectStub<ComputerDurableObject> {
    return besideHosts(this.env.COMPUTERS as unknown as DurableObjectNamespace<ComputerDurableObject>, this.accountId(), this.env);
  }

  private poolObject(): DurableObjectStub<ComputerDurableObject> {
    return besideHosts(this.env.COMPUTERS as unknown as DurableObjectNamespace<ComputerDurableObject>, POOL_OBJECT, this.env);
  }

  private poolSlotObject(poolId: string): DurableObjectStub<ComputerDurableObject> {
    return besideHosts(this.env.COMPUTERS as unknown as DurableObjectNamespace<ComputerDurableObject>, poolId, this.env);
  }

  /** Reminds the pool to look at itself, at most every few minutes, off the request's path. */
  private kickPool(): void {
    if (this.poolTarget() === 0) return;
    const last = Number(this.setting("poolKickedAt") ?? 0);
    if (Date.now() - last < POOL_KICK_INTERVAL_MS) return;
    this.put("poolKickedAt", String(Date.now()));
    this.ctx.waitUntil(
      this.poolObject()
        .poolKick()
        .catch((error: unknown) => console.warn(JSON.stringify({ level: "warn", event: "computer.pool_kick_failed", message: errorText(error) }))),
    );
  }

  /**
   * A warm computer instead of a new one, when the organization has none and
   * a pool is configured. Every organization claims, whatever its plan: the
   * pool is at the default size, and a "max" organization's computer grows to
   * its size once connected and idle (reconcileSize). Null: no claim, create the
   * usual way. The steps are in this file's header.
   */
  private async claimFromPool(accountId: string): Promise<LifecycleReply | null> {
    if (this.poolTarget() === 0) return null;
    if (this.lifecycle.row() || isPoolId(accountId)) return null;
    if (missingEdgeConfig(this.env).length) return null;
    const started = Date.now();
    let claim: PoolClaim | null;
    try {
      claim = (await this.poolObject().poolClaim(accountId)) as PoolClaim | null;
    } catch (error) {
      console.error(JSON.stringify({ level: "error", event: "computer.pool_claim_failed", accountId, message: errorText(error) }));
      return null;
    }
    if (!claim) {
      console.log(JSON.stringify({ level: "info", event: "computer.pool_empty", accountId }));
      return null;
    }
    const adopted: AdoptedComputer = {
      prefix: claim.prefix,
      size: claim.size,
      diskGiB: claim.diskGiB,
      zone: claim.zone,
      sshPublicKey: claim.sshPublicKey,
      poolSlot: claim.poolId,
    };
    if (!(await this.lifecycle.adopt(accountId, adopted))) {
      // Cannot happen while creates are serialised (ensuring); if it does, the
      // pool computer is transferred and nobody's: log it for a person.
      console.error(JSON.stringify({ level: "error", event: "computer.pool_claim_orphaned", accountId, poolId: claim.poolId }));
      return { status: 200 };
    }
    let sent = false;
    try {
      ({ sent } = await this.poolSlotObject(claim.poolId).assignPoolHost(claim.poolId, accountId));
    } catch (error) {
      console.error(JSON.stringify({ level: "error", event: "computer.pool_assign_failed", accountId, poolId: claim.poolId, message: errorText(error) }));
    }
    this.put("assignPendingSince", String(Date.now()));
    this.put("assignPoolSlot", claim.poolId);
    await this.schedule("assign", Date.now() + ASSIGN_ACK_MS);
    // A paid organization's computer grows once its host is here (hello schedules it too).
    await this.schedule("size", Date.now() + SIZE_RECHECK_MS);
    console.log(
      JSON.stringify({ level: "info", event: "computer.pool_claim", accountId, poolId: claim.poolId, assignSent: sent, ms: Date.now() - started }),
    );
    return { status: 202 };
  }

  /** The claimed computer's host never said hello as this organization. */
  private assignCheck(): void {
    const since = this.setting("assignPendingSince");
    if (!since) return;
    if (this.socket()) {
      this.remove("assignPendingSince", "assignPoolSlot");
      return;
    }
    console.error(
      JSON.stringify({
        level: "error",
        event: "computer.pool_assign_unacknowledged",
        accountId: this.setting("accountId"),
        poolId: this.setting("assignPoolSlot"),
        sinceMs: Date.now() - Number(since),
      }),
    );
    this.remove("assignPendingSince", "assignPoolSlot");
  }

  // ------------------------------------------------------------------ warm pool: the slot table (`computer-pool`)

  private poolTable(): ComputerPool {
    this.bind(POOL_OBJECT);
    this.pool ??= new ComputerPool({
      sql: this.ctx.storage.sql,
      target: () => this.poolTarget(),
      slot: (poolId) => {
        const stub = this.poolSlotObject(poolId);
        return {
          start: () => stub.startPoolComputer(poolId) as Promise<LifecycleReply>,
          status: () => stub.poolComputerStatus(poolId) as Promise<PoolSlotStatus>,
          release: (organizationId) => stub.releasePoolComputer(poolId, organizationId) as Promise<AdoptedComputer | null>,
          retire: () => stub.retirePoolComputer(poolId) as Promise<void>,
          probe: (token) => stub.probeToken(token) as Promise<ProbeOutcome>,
        };
      },
      setAlarm: (at) => this.schedule("pool", at),
    });
    return this.pool;
  }

  /** A warm computer for an organization, or null (the pool is empty). */
  poolClaim(organizationId: string): Promise<PoolClaim | null> {
    return this.poolTable().claim(organizationId);
  }

  /** A slot's host said hello. */
  poolHostConnected(poolId: string): Promise<void> {
    return this.poolTable().connected(poolId);
  }

  /** Makes sure the pool's alarm runs, without moving one already scheduled. */
  async poolKick(): Promise<void> {
    this.poolTable();
    // A row claimed by a refill now running does not count: that refill may find nothing more to do, and drop it.
    if (![...this.ctx.storage.sql.exec("SELECT 1 FROM alarms WHERE purpose = 'pool' AND firing IS NULL")].length) await this.schedule("pool", Date.now());
  }

  /**
   * Work 081: checks a Claude setup token through one warm slot for the
   * dashboard user `user`; rate-limited, behind a breaker, and writing
   * nothing to the slot table (pool.ts).
   */
  poolProbe(token: string, user: string): Promise<PoolProbeResult> {
    return this.poolTable().probe(token, user);
  }

  /** The slot table, for operators and tests. */
  poolSlots(): PoolSlot[] {
    return this.poolTable().slots();
  }

  // ------------------------------------------------------------------ warm pool: a pool computer (`pool-<random>`)

  private bindPool(poolId: string): void {
    if (!isPoolId(poolId)) throw new Error("not a pool computer");
    this.bind(poolId);
  }

  /** Creates the pool computer: the free size and the default disk, like a new free organization's. */
  startPoolComputer(poolId: string): Promise<LifecycleReply> {
    this.bindPool(poolId);
    return this.lifecycle.create(poolId, { size: sizeFor(this.env, "default"), diskGiB: defaultDiskGiB(this.env) });
  }

  poolComputerStatus(poolId: string): PoolSlotStatus {
    this.bindPool(poolId);
    return { state: this.lifecycle.row()?.state ?? null, connected: this.socket() !== undefined, proxy: this.access.models.hostReady() };
  }

  /**
   * Work 081: a pool computer checks a Claude setup token for the dashboard
   * through its host's model proxy. Only a pool computer that is still the
   * pool's (row `ready`, not `transferred`) with its host connected: an
   * organization's computer answers `not_pool`, so this call can never send
   * a token through a customer's computer. Writes nothing (the store's probe
   * keeps its resolver in memory); a slot claimed or evicted mid-probe drops
   * the late answer and the caller times out.
   */
  async probeToken(token: string): Promise<ProbeOutcome> {
    if (!isPoolId(this.setting("accountId") ?? "")) return { error: "not_pool" };
    if (this.lifecycle.row()?.state !== "ready" || !this.socket()) return { error: "not_ready" };
    return (await this.access.models.probe(token, SLOT_PROBE_TIMEOUT_MS)) ?? { error: "no_proxy" };
  }

  /** Hands the computer over if it is ready with its host connected; from here this object leaves it alone. */
  releasePoolComputer(poolId: string, organizationId: string): AdoptedComputer | null {
    this.bindPool(poolId);
    if (!this.socket()) return null;
    const computer = this.lifecycle.transfer();
    if (computer) this.put("claimedBy", organizationId);
    return computer;
  }

  /** Tells the connected host it now belongs to the organization; true if a host was there to tell. */
  async assignPoolHost(poolId: string, organizationId: string): Promise<{ sent: boolean }> {
    this.bindPool(poolId);
    if (this.setting("claimedBy") !== organizationId) throw new Error("this pool computer was not released to that organization");
    this.put("assignTo", organizationId);
    return { sent: this.send(await this.assignMessage(organizationId)) };
  }

  private async assignMessage(organizationId: string): Promise<CalvinGatewayToHost> {
    if (!this.env.COMPUTER_HOST_TOKEN_KEY) throw new ComputersNotConfigured(["COMPUTER_HOST_TOKEN_KEY"]);
    if (!this.env.COMPUTER_HOST_GATEWAY_URL) throw new ComputersNotConfigured(["COMPUTER_HOST_GATEWAY_URL"]);
    return {
      t: "assign",
      organizationId,
      hostToken: await hostToken(this.env.COMPUTER_HOST_TOKEN_KEY, organizationId),
      gatewayUrl: gatewayUrl(this.env.COMPUTER_HOST_GATEWAY_URL, organizationId),
    };
  }

  /** Deletes the pool computer with both disks; a transferred one is not this object's any more. */
  async retirePoolComputer(poolId: string): Promise<void> {
    this.bindPool(poolId);
    const row = this.lifecycle.row();
    if (!row || row.state === "transferred" || row.state === "deleted" || row.state === "deleting") return;
    await this.lifecycle.delete({ deleteDisk: true });
  }

  // ------------------------------------------------------------------ session API (work 084)

  /** One session API operation (http/api/dispatch.ts resolved the caller); never throws for a refusal. */
  async computerApi(accountId: string, caller: ApiRequest, op: ApiOp | SecretsApiOp | SessionComputerOp | ConnectionsApiOp): Promise<ApiReply> {
    this.bind(accountId);
    // The edge checked the session's access with Org and refused session keys.
    if (isConnectionsApiOp(op)) return this.appConnections.api(caller, op);
    if (op.op === "session.computer") {
      // The edge checked the session's access with Org. Read only: nothing here wakes the machine.
      const row = this.api.row(op.sessionId);
      const machine = this.lifecycle.view();
      return {
        status: 200,
        body: {
          computer: {
            machine: machine ? { ...machine, shared: true } : null,
            thread: row ? { runner: row.status, activeTurnId: row.activeTurnId, model: row.model, effort: row.effort, mode: row.mode, workspace: "/workspace" } : null,
          },
        },
      };
    }
    if (op.op === "secrets.session.put" || op.op === "secrets.session.list" || op.op === "secrets.session.delete") {
      // The edge checked the session's access with Org; this is its runner's row.
      const row = this.api.row(op.sessionId);
      if (!row) return { status: 404, error: { code: "session_not_found", message: "No such session." } };
      return this.secrets.api(caller, op as SecretsApiOp, row.key);
    }
    if (op.op.startsWith("secrets.")) return this.secrets.api(caller, op as SecretsApiOp);
    return this.api.handle(caller, op as ApiOp);
  }

  /** The edge's key events (created or changed; revoked): the wire's KV records follow. */
  async keysSync(accountId: string, key: SyncedKey): Promise<void> {
    this.bind(accountId);
    await this.keys.sync(key);
  }

  async keysRevoke(accountId: string, keyId: string): Promise<boolean> {
    this.bind(accountId);
    return this.keys.revoke(keyId);
  }

  private apiComputerStatus(): "ready" | "asleep" | "not_set_up" {
    const row = this.lifecycle.row();
    if (!row || row.state === "deleted") return "not_set_up";
    if (row.state === "parked" || row.state === "parking") return "asleep";
    return "ready";
  }

  /** No host to take an API call: start or wake the computer, without any Slack notice. */
  private async wakeForApi(): Promise<void> {
    const row = this.lifecycle.row();
    if (!row || row.state === "deleted" || row.state === "failed") await this.ensureComputer(this.accountId());
    else if (row.state === "parked" || row.state === "parking") await this.wakeComputer();
    this.noteActivity();
  }

  /**
   * Work is about to come (someone types, a wire client connects): a parked computer is woken for it, where a turn
   * would be let wake it, and a running one counts as in use. Quiet: nobody is told of a refusal, and billing that
   * cannot answer refuses. Never creates a computer: that is the work's own to do (`wakeForApi`).
   */
  private async wakeAhead(): Promise<Ahead> {
    const state = this.lifecycle.row()?.state;
    if (state === "provisioning" || state === "waking" || state === "resizing" || state === "ready") {
      this.noteActivity();
      return "up";
    }
    if (state !== "parked" && state !== "parking") return "not_set_up";
    const allowed = async () => !(await this.needsSubscription()) && ((await this.admission()).deliver || (await this.onFallbackOnly()));
    if (!(await allowed().catch(() => false))) return "asleep";
    console.log(JSON.stringify({ level: "info", event: "computer.wake_ahead", accountId: this.setting("accountId") }));
    // lifecycle.wake answers false when a wake is already in flight: still on its way up.
    await this.wakeComputer();
    this.noteActivity();
    return "waking";
  }

  /** Billing's admission (cached, revalidated off the path; ADMISSION_FRESH_MS), with nothing told. Throws when billing is unavailable. */
  private async admission(): Promise<DeliveryAdmission> {
    const accountId = this.accountId();
    const stored = this.storedAdmission();
    const age = stored ? Date.now() - stored.checkedAt : Infinity;
    if (stored?.allowed === true && age < ADMISSION_MAX_AGE_MS) {
      if (age >= ADMISSION_FRESH_MS) this.recheckAdmission(accountId);
      return { deliver: true, ...(stored.warning ? { warning: stored.warning } : {}) };
    }
    return this.checkAdmission(accountId);
  }

  /**
   * A session's turn asks to spend, before the computer is woken (the drain's credit gate). Refused: a
   * Slack thread is owed the paywall. Admitted: a paywall told before is forgotten, and a standing
   * warning is owed once per reason. Throws when billing is unavailable.
   */
  private async admitSpend(row: Pick<ApiRow, "sessionId" | "originType" | "bot" | "key" | "model">): Promise<true | { refused: string }> {
    const admission = await this.admission();
    if (admission.deliver) {
      if (this.setting("billingPaywalled")) {
        this.remove("billingPaywalled");
        this.oweSlack("billing:admitted", { kind: "admitted" });
      }
      if (admission.warning) this.oweWarning(admission.warning, row.sessionId);
      return true;
    }
    // Out of credits, with a healthy fallback of its own connected: the turn runs on it (2026-12-24, Mo: "Run on
    // the fallback"), and a bot's on its owner's plan too. The paywall stays as told, so credits coming back is still news.
    if (await (row.bot === null ? this.onFallbackOnly() : this.botRunsWithoutCredits(row))) {
      console.log(JSON.stringify({ level: "info", event: "computer.delivery_on_fallback", accountId: this.accountId(), haltReason: admission.haltReason ?? null }));
      return true;
    }
    console.log(JSON.stringify({ level: "info", event: "computer.delivery_refused_credits", accountId: this.accountId() }));
    if (row.originType === "slack") this.owePaywall(row.sessionId, { onPro: admission.onPro === true, haltReason: admission.haltReason ?? null });
    return { refused: outOfCreditsReason(admission.onPro === true, admission.haltReason ?? null) };
  }

  /**
   * Whether an organization billing refuses can still run: it has a healthy fallback of its own (work 164), for
   * either harness, which its sessions' model calls go to before the platform's (org-model-key.ts).
   */
  private async onFallbackOnly(): Promise<boolean> {
    if (!this.setting("accountId")) return false;
    for (const provider of ORG_KEY_PROVIDERS) if (await this.fallbacks.serving(provider)) return true;
    return false;
  }

  /** The same for a published bot's turn, which `routeBot` sends where this finds something: its organization's own for its harness, or its owner's plan. */
  private async botRunsWithoutCredits(row: Pick<ApiRow, "sessionId" | "key" | "model">): Promise<boolean> {
    if (!this.setting("accountId")) return false;
    const harness = harnessOf(this.access, row);
    if (await this.fallbacks.serving(harness === "codex" ? "openai" : "anthropic")) return true;
    return servingSeat(this.access, await this.actors.org().ownerOfBot(row.sessionId), harness, this.userOf) !== undefined;
  }

  /** The paywall, owed to the session's Slack thread; `billingPaywalled` until a turn is admitted again. */
  private owePaywall(sessionId: string, why: { onPro: boolean; haltReason: string | null }): void {
    this.put("billingPaywalled", "1");
    this.oweSlack(`billing:paywall:${sessionId}`, { kind: "paywall", sessionId, ...why });
  }

  /** The warning before the stop, owed once per reason and run (`billingWarned`); a Slack that could not tell anyone clears it. */
  private oweWarning(warning: BillingWarning, sessionId: string): void {
    const mark = `${warning.reason}:${warning.since ?? 0}`;
    if (this.setting("billingWarned") === mark) return;
    this.put("billingWarned", mark);
    this.oweSlack("billing:warning", { kind: "warning", reason: warning.reason, since: warning.since, sessionId });
  }

  /** A billing notice owed to Slack, in order with the others (one group), and sent now. */
  private oweSlack(key: string, n: BillingNotice): void {
    owed.add(this.store, { group: BILLING_NOTICES, key, call: "billing", body: n });
    this.sendNotices(BILLING_NOTICES, "computer.billing_notice_failed");
  }

  /** That a session's messages are held, owed once to its Slack thread (`held:<id>`): its drain is tried again for a day. */
  private oweHeld(sessionId: string): void {
    const held = `held:${sessionId}`;
    if (this.setting(held)) return;
    this.put(held, "1");
    owed.add(this.store, { group: held, call: "held", body: sessionId });
    this.sendNotices(held, "computer.held_notice_failed");
  }

  private sendNotices(group: string, failed: string): void {
    this.ctx.waitUntil(this.api.runOwed(group).catch((error: unknown) => console.warn(JSON.stringify({ level: "warn", event: failed, message: errorText(error) }))));
  }

  /** The calls owed here that are not drains: notices to Slack, a billing one measured when shown (086 funnel). */
  private async sendOwed(call: string, body: unknown): Promise<void> {
    if (call === "held") return this.actors.slack().held(body as string);
    if (call === "bot-tokens") {
      if (!(await this.botTokens.retry(body as string))) throw new Error("GitHub has not said that every token is revoked");
      return;
    }
    if (call !== "billing") {
      console.warn(JSON.stringify({ level: "warn", event: "computer.owed_unknown", call }));
      return;
    }
    const n = body as BillingNotice;
    const told = await this.actors.slack().billing(n);
    if (n.kind === "warning" && told === "missed" && this.setting("billingWarned") === `${n.reason}:${n.since ?? 0}`) this.remove("billingWarned");
    if (told !== "shown") return;
    if (n.kind === "paywall") await this.telemetry.within(undefined, async (t) => paywallShown(t, n.haltReason));
    else if (n.kind === "warning") await this.telemetry.within(undefined, async (t) => t.emit("billing.warning_shown", { data: { reason: n.reason, surface: "slack" } }));
  }

  /** The recovery tick at `at`, or earlier if one is already due sooner. */
  private async scheduleRecover(at: number): Promise<void> {
    const current = [...this.ctx.storage.sql.exec<{ at: number }>("SELECT at FROM alarms WHERE purpose = 'recover'")][0]?.at;
    if (current !== undefined && current <= at && current > Date.now()) return;
    await this.schedule("recover", at);
  }

  sessions(accountId: string): ComputerSession[] {
    this.bind(accountId);
    const teamId = this.setting("slackTeamId") ?? null;
    return [...this.ctx.storage.sql.exec<SessionRow>(`${SESSION_SELECT} WHERE channel_id != '' ORDER BY updated_at DESC LIMIT 200`)].map((row) => ({
      key: row.key,
      title: row.title,
      channelId: row.channelId,
      threadTs: row.threadTs,
      ownerSlackUserId: row.ownerId,
      status: publicStatus(row.status),
      updatedAt: new Date(row.updatedAt).toISOString(),
      slackUrl: slackThreadUrl(teamId ?? row.teamId, row.channelId, row.threadTs),
    }));
  }

  /** Resize and disk growth, for operators; no public route yet. */
  resizeComputer(accountId: string, size: string): Promise<LifecycleReply> {
    this.bind(accountId);
    return this.lifecycle.resize(size);
  }

  /**
   * Takes down a stuck computer's VM, keeping its data disk, for operators; no
   * public route yet. The next create starts it again on the configured size.
   */
  resetComputer(accountId: string): Promise<LifecycleReply> {
    this.bind(accountId);
    return this.lifecycle.delete({ deleteDisk: false });
  }

  /**
   * A one-hour push credential for one of this organization's Code.Storage
   * repositories: its automations (work 067) or its memory (work 170).
   */
  private async repositoryPushCredential(kind: "automation-repo" | "memory-repo"): Promise<CalvinGitHubToken> {
    if (!this.env.SERVERLESS_AGENTS_DB) throw new Error("Organization repositories are not configured on this gateway");
    const env = { ...this.env, SERVERLESS_AGENTS_DB: this.env.SERVERLESS_AGENTS_DB } as AutomationRepositoryEnv;
    const input = { accountId: this.accountId(), userId: "computer" };
    const credential: AutomationRepositoryCredential =
      kind === "automation-repo" ? await automationRepositoryCredential(env, input) : await memoryRepositoryCredential(env, input);
    return { token: credential.password, expiresAt: credential.expiresAt, remoteUrl: credential.remoteUrl, username: credential.username };
  }

  /** Work 183: presigned URLs of `<person>/<thread>/<name>` in the organization's threads bucket on Tigris. */
  private async threadHistoryCredential(history: string | undefined): Promise<CalvinGitHubToken> {
    const [person, thread, name, ...rest] = (history ?? "").split("/");
    if (!this.env.SERVERLESS_AGENTS_DB) throw new Error("Thread history is not configured on this gateway");
    if (!person || !thread || !name || rest.length) throw new Error("Thread history is asked for as <person>/<thread>/<name>");
    const env = { ...this.env, SERVERLESS_AGENTS_DB: this.env.SERVERLESS_AGENTS_DB } as ThreadHistoryEnv;
    const urls = await threadHistoryUrls(env, { accountId: this.accountId(), person, thread, name });
    return { token: "", expiresAt: urls.expiresAt, putUrl: urls.putUrl, getUrl: urls.getUrl };
  }

  /** Work 183: the push credential for the private mirror of the one repository `repos` names. */
  private async threadMirrorPushCredential(repos: string[] | undefined): Promise<CalvinGitHubToken> {
    if (!this.env.SERVERLESS_AGENTS_DB) throw new Error("Organization repositories are not configured on this gateway");
    if (repos?.length !== 1) throw new Error("A thread mirror is for one repository");
    const env = { ...this.env, SERVERLESS_AGENTS_DB: this.env.SERVERLESS_AGENTS_DB } as AutomationRepositoryEnv;
    const credential = await threadMirrorCredential(env, { accountId: this.accountId(), fullName: repos[0]! });
    return { token: credential.password, expiresAt: credential.expiresAt, remoteUrl: credential.remoteUrl, username: credential.username };
  }

  growComputerDisk(accountId: string, diskGiB: number): Promise<LifecycleReply> {
    this.bind(accountId);
    return this.lifecycle.growDisk(diskGiB);
  }

  /**
   * Turns on the computer's CI disk (work 168): a second disk at LUN 1 the
   * host mounts at /ci. Idempotent; a running computer gets it hot-attached,
   * any other on its next create or wake. PR 4 calls it for Max organizations.
   */
  enableComputerCi(accountId: string, diskGiB?: number): Promise<LifecycleReply> {
    this.bind(accountId);
    return this.lifecycle.enableCiDisk(diskGiB);
  }

  // ------------------------------------------------------------------ preview URLs (work 074; the previews Worker asks)

  /** The `preview` part of a welcome; never fails the welcome (a broken tunnel row only costs previews). */
  private async previewWelcome(): Promise<{ preview?: CalvinPreviewConfig }> {
    try {
      const preview = await this.previews.hostConfig();
      return preview ? { preview } : {};
    } catch (error) {
      console.error(JSON.stringify({ level: "error", event: "computer.preview_config_failed", message: errorText(error) }));
      return {};
    }
  }

  /** The organization's computer, as the previews Worker needs it; never binds an object (the Worker names it). */
  private previewOrganization(): boolean {
    const accountId = this.setting("accountId");
    return Boolean(accountId) && !isPoolId(accountId!);
  }

  /** Asked when the tunnel is not connected (530): asleep gets the Wake button, waking the refreshing page. */
  previewState(): PreviewComputerState {
    if (!this.previewOrganization()) return "gone";
    const state = this.lifecycle.row()?.state;
    if (state === "parked" || state === "parking") return "asleep";
    if (state === "provisioning" || state === "waking" || state === "resizing") return "waking";
    if (state === "ready") return this.socket() ? "ready" : "waking";
    return "gone";
  }

  /**
   * A visitor pressed Wake on a registered name's page. Wakes a parked
   * computer, at most PREVIEW_WAKE_LIMIT times an hour, and says nothing in
   * Slack (ensureAwake's notices are for people in a thread).
   */
  async wakeForPreview(name: string): Promise<"waking" | "refused"> {
    if (!this.previewOrganization() || !this.previews.registered(name)) return "refused";
    const state = this.previewState();
    // Already on its way up (or up, with the tunnel still connecting): nothing to do, nothing to charge.
    if (state === "waking" || state === "ready") return "waking";
    if (state !== "asleep" || !this.previews.allowWake()) return "refused";
    console.log(JSON.stringify({ level: "info", event: "computer.preview_wake", accountId: this.setting("accountId"), name }));
    // lifecycle.wake answers false when the row changed under it (deleting, a wake already in flight).
    if (!(await this.wakeComputer())) return "refused";
    this.noteActivity();
    return "waking";
  }

  /**
   * The wire found the tunnel down (530) under a key's connection: wake a
   * parked computer as an API call would, unless billing refuses it (a free
   * trial over), when it stays asleep and the client is told to back off.
   */
  async wireWake(): Promise<"waking" | "asleep" | "gone"> {
    if (!this.previewOrganization()) return "gone";
    const machine = await this.wakeAhead();
    return machine === "not_set_up" ? "gone" : machine === "asleep" ? "asleep" : "waking";
  }

  connectionToAsk(q: Parameters<AppConnections["toAsk"]>[0]): Promise<ConnectionToAsk> {
    return this.appConnections.toAsk(q);
  }

  repositoryToAsk(bot: string, fullName: string, rights: RepositoryRights): ReturnType<ComputerRpc["repositoryToAsk"]> {
    return this.botGrantLists.repositoryToAsk(bot, fullName, rights);
  }

  botGrants(bot: string): ReturnType<ComputerRpc["botGrants"]> {
    return this.botGrantLists.of(bot);
  }

  grantsOfBots(bots: string[]): ReturnType<ComputerRpc["grantsOfBots"]> {
    return this.botGrantLists.ofEach(bots);
  }

  givableToBot(q: Parameters<ComputerRpc["givableToBot"]>[0]): ReturnType<ComputerRpc["givableToBot"]> {
    return this.botGrantLists.givable(q);
  }

  putBotGrant(put: PutBotGrant): ReturnType<ComputerRpc["putBotGrant"]> {
    return this.botGrantLists.put(put);
  }

  removeBotGrant(q: Parameters<ComputerRpc["removeBotGrant"]>[0]): ReturnType<ComputerRpc["removeBotGrant"]> {
    return this.botGrantLists.remove(q);
  }

  /** Whether the session is beneath a published bot. */
  private async publishedBot(key: string): Promise<boolean> {
    const sessionId = this.sessionIdOf(key);
    return !!sessionId && (await this.actors.org().subjectOf(sessionId)).kind === "bot";
  }

  /** The API's `/work/results/{id}/file` (contract.ts): a parked computer is woken, and the client told to try again. */
  async workspaceFile(q: { member: string; sessionId: string; path: string; ifNoneMatch?: string | null }): Promise<Response> {
    const unavailable = (retryAfterMs: number) =>
      Response.json({ code: "computer_unavailable", message: "The computer is not reachable. Try again shortly.", retryAfterMs }, { status: 503 });
    const tunnelId = this.previews.tunnelId();
    if (!tunnelId || !this.env.PREVIEW_PLATFORM_KEY) return unavailable(60_000);
    const target = { platformKey: this.env.PREVIEW_PLATFORM_KEY, tunnelId, tunnelDomain: this.env.WIRE_TUNNEL_DOMAIN || DEFAULT_WIRE_TUNNEL_DOMAIN };
    const r = await workspaceFile(target, q).catch(() => null);
    // 530: the tunnel has no connector, as the wire Worker sees a parked computer.
    if (!r || r.status === 530 || r.status === 502) return unavailable((await this.wireWake()) === "waking" ? 5_000 : 60_000);
    return r;
  }

  /** A preview served a visitor (at most every 30 s per name and isolate): the computer is in use, so it does not park. */
  notePreviewHit(): void {
    if (this.previewOrganization() && this.lifecycle.row()?.state === "ready") this.noteActivity();
  }

  /** The host's `/data` usage (work 071): grow the data disk near capacity, up to COMPUTER_MAX_DISK_GIB. */
  private async diskReported(report: DiskReport): Promise<void> {
    const row = this.lifecycle.row();
    // Self-managed VMs (work 105): the operator grows the disk.
    if (row?.state !== "ready" || selfManagedVms(this.env)) return;
    const now = Date.now();
    const decision = diskDecision(report, { diskGiB: row.diskGiB, maxGiB: maxDiskGiB(this.env), grownAt: Number(this.setting("diskGrownAt") ?? 0) }, now);
    if (decision.action === "none") return;
    const base = { accountId: this.setting("accountId"), diskGiB: row.diskGiB, usedPct: Math.round(decision.usedShare * 100) };
    // `ceiling` is for alerting: the disk is nearly full and will not grow on its own.
    if (decision.action !== "grow") {
      const level = decision.action === "ceiling" ? "error" : "info";
      console.log(JSON.stringify({ level, event: `computer.disk_${decision.action}`, ...base }));
      return;
    }
    const reply = await this.lifecycle.growDisk(decision.diskGiB);
    if (reply.status !== 200) {
      console.log(JSON.stringify({ level: "error", event: "computer.disk_grow_failed", ...base, to: decision.diskGiB, error: reply.error }));
      return;
    }
    this.put("diskGrownAt", String(now));
    console.log(JSON.stringify({ level: "info", event: "computer.disk_grown", ...base, to: decision.diskGiB }));
  }

  /** A DM from the bot: conversations.open, then chat.postMessage. Whether it was posted. */
  private async directMessage(userId: string, text: string): Promise<boolean> {
    const opened = await this.slack("conversations.open", { users: userId });
    const channel = opened.ok ? opened.channel?.id : undefined;
    const posted = channel ? await this.slack("chat.postMessage", { channel, text }) : opened;
    if (!posted.ok) {
      console.warn(JSON.stringify({ level: "warn", event: "computer.slack_dm_failed", step: channel ? "chat.postMessage" : "conversations.open", error: posted.error ?? "unknown" }));
      return false;
    }
    return true;
  }

  private storedAdmission(): StoredAdmission | null {
    try {
      const raw = this.setting("admission");
      return raw ? (JSON.parse(raw) as StoredAdmission) : null;
    } catch {
      return null;
    }
  }

  /**
   * Billing's answer now (admission.ts), stored unless a check that started
   * later has already stored its own (ADMISSION_FRESH_MS). Throws when
   * billing is unavailable, and stores nothing.
   */
  private async checkAdmission(accountId: string): Promise<DeliveryAdmission> {
    const generation = Number(this.setting("admissionGeneration") ?? 0) + 1;
    this.put("admissionGeneration", String(generation));
    const checkedAt = Date.now();
    const admission = await admitDelivery(this.env, accountId);
    const stored = this.storedAdmission();
    if (!stored || stored.generation < generation) {
      const next: StoredAdmission = { generation, allowed: admission.deliver, checkedAt, ...(admission.warning ? { warning: admission.warning } : {}) };
      this.put("admission", JSON.stringify(next));
    }
    return admission;
  }

  /** Re-asks billing in the background: one at a time, at most once per ADMISSION_FRESH_MS; unavailable leaves the stored admission to age out. */
  private recheckAdmission(accountId: string): void {
    if (this.recheckingAdmission || Date.now() - this.admissionRecheckedAt < ADMISSION_FRESH_MS) return;
    this.admissionRecheckedAt = Date.now();
    this.recheckingAdmission = this.checkAdmission(accountId)
      .then(
        () => {},
        () => {},
      )
      .finally(() => {
        this.recheckingAdmission = undefined;
      });
    this.ctx.waitUntil(this.recheckingAdmission);
  }

  /**
   * A conversation's session, owned by whoever started it. Mode and model are
   * unset unless inherited (a spawned thread): the runner's defaults apply.
   */
  /**
   * A new thread's explicit prefix wins over its owner's default. Later
   * default changes affect later threads; existing threads use !codex/off.
   */
  private chooseHarness(key: string, owner: string, override?: CalvinHarness): void {
    const { harness, via } = override ? { harness: override, via: "prefix" } : this.access.agents.harnessFor(owner);
    if (harness === "codex") this.access.models.setHarness(key, "codex");
    console.log(JSON.stringify({ level: "info", event: "computer.thread_harness", harness, via }));
  }

  /**
   * The Slack actor's interactions that are this Computer's (the contract's list), as the presser. The
   * workspace is the one the Slack actor last reported; a `v:` button's session is named by its id.
   */
  async interaction(p: Principal, c: Parameters<ComputerRpc["interaction"]>[1]): Promise<SlackModalReply> {
    this.bind(p.org);
    if (typeof c.interaction !== "object" || c.interaction === null) return {};
    let interaction = c.interaction as SlackInteraction;
    // The presser is the interaction's Slack user (the Slack actor checked them; a linked person's subject is their member id).
    const userId = interaction.user?.id;
    if (!userId || (p.subject.startsWith("slack:") && !p.subject.endsWith(`:${userId}`))) return {};
    if (interaction.team?.id !== (this.setting("slackSeen") ? this.setting("slackLinked") : this.setting("slackTeamId"))) return {};
    const action = interaction.actions?.[0];
    if (c.sessionId && action?.action_id?.startsWith("v:")) {
      const key = [...this.ctx.storage.sql.exec<{ key: string }>("SELECT runner_key AS key FROM sessions WHERE session_id = ?", c.sessionId)][0]?.key;
      // No runner row here: the handler answers that the session is gone.
      interaction = { ...interaction, actions: [{ ...action, action_id: `v:${key ?? c.sessionId}` }, ...(interaction.actions ?? []).slice(1)] };
    }
    return this.interact(userId, interaction);
  }

  /** The Slack actor only: a person left the workspace, was deactivated or became a guest; their subscriptions go. */
  async memberLeft(slackUserId: string): Promise<void> {
    const named = this.ctx.id.name;
    if (!this.setting("accountId") && named && !named.startsWith("computer-") && !isExtraMachine(named)) this.bind(named);
    if (!this.setting("accountId")) return;
    await this.withSeats(this.access.models.memberRemoved(slackUserId));
  }

  private async interact(userId: string, interaction: SlackInteraction): Promise<SlackModalReply> {
    // The subscription modals (work 097, 6b): only where ModelAccess has them.
    const slack = this.access.slack;
    // Work 077: the Claude subscription modal; errors keep it open, `view` replaces it while the token is checked.
    if (slack && interaction.type === "view_submission" && interaction.view?.callback_id === MODEL_VIEW) {
      const { errors, view, after } = await slack.claude.submit(interaction.view as ModelSubmittedView, userId);
      if (after) this.ctx.waitUntil(this.withSeats(after()).catch((error) => console.error(JSON.stringify({ level: "error", event: "computer.model_followup_failed", message: errorText(error) }))));
      return errors ? { errors } : view ? { view } : {};
    }
    // Work 082: the ChatGPT paste modal; errors keep it open.
    if (slack && interaction.type === "view_submission" && interaction.view?.callback_id === MODEL_VIEW_CODEX) {
      const { errors, after } = await slack.codex.submit(interaction.view as ModelSubmittedView, userId);
      if (after) this.ctx.waitUntil(this.withSeats(after()).catch((error) => console.error(JSON.stringify({ level: "error", event: "computer.model_followup_failed", provider: "chatgpt", message: errorText(error) }))));
      return errors ? { errors } : {};
    }
    // Work 080: the grant-a-connection modal.
    if (interaction.type === "view_submission" && interaction.view?.callback_id === CONNECTION_VIEW) {
      const { errors, after } = await this.connections.submit(interaction.view, userId);
      if (after) this.ctx.waitUntil(after().catch((error) => console.error("computer.connection_followup_failed", errorText(error))));
      return errors ? { errors } : {};
    }
    if (interaction.type === "view_submission" && interaction.view) {
      const { errors, after } = await this.secrets.submit(interaction.view as SubmittedView, userId);
      if (after) this.ctx.waitUntil(after().catch((error) => console.error("computer.secret_followup_failed", errorText(error))));
      return errors ? { errors } : {};
    }
    const actionId = interaction.actions?.[0]?.action_id ?? "";
    if (actionId.startsWith("s:") && interaction.trigger_id) {
      const container = interaction.container;
      const channelId = interaction.channel?.id ?? container?.channel_id;
      await this.secrets.open(actionId, interaction.trigger_id, {
        userId,
        ...(channelId ? { channelId } : {}),
        ...(container?.thread_ts ? { threadTs: container.thread_ts } : {}),
        ...(container?.message_ts ? { messageTs: container.message_ts } : {}),
      });
      return {};
    }
    // `!connections`' Revoke: the list, redrawn, replaces the message.
    if (actionId.startsWith(REVOKE_PREFIX)) {
      const { text, blocks } = await this.connections.revoke(interaction.actions?.[0]?.value ?? "", userId);
      const responseUrl = interaction.response_url;
      if (responseUrl) await fetch(responseUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ replace_original: true, text, blocks }) });
      return {};
    }
    if (actionId.startsWith("cn:") && interaction.trigger_id) {
      const container = interaction.container;
      const channelId = interaction.channel?.id ?? container?.channel_id;
      await this.connections.open(actionId, interaction.trigger_id, {
        userId,
        ...(channelId ? { channelId } : {}),
        ...(container?.thread_ts ? { threadTs: container.thread_ts } : {}),
        ...(container?.message_ts ? { messageTs: container.message_ts } : {}),
      });
      return {};
    }
    if (slack && (actionId === CONNECT_ACTION || actionId === CODEX_CONNECT_ACTION) && interaction.trigger_id) {
      const container = interaction.container;
      const channelId = interaction.channel?.id ?? container?.channel_id;
      await (actionId === CODEX_CONNECT_ACTION ? slack.codex : slack.claude).open(interaction.trigger_id, {
        userId,
        ...(channelId ? { channelId } : {}),
        ...(container?.thread_ts ? { threadTs: container.thread_ts } : {}),
      });
      return {};
    }
    if (slack && (actionId === DISCONNECT_ACTION || actionId === CODEX_DISCONNECT_ACTION)) {
      const responseUrl = interaction.response_url;
      const disconnected = (actionId === CODEX_DISCONNECT_ACTION ? slack.codex : slack.claude).disconnect(userId, async (text) => {
        if (responseUrl) await fetch(responseUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ replace_original: true, text }) });
      });
      await this.withSeats(disconnected);
      return {};
    }
    // "Set it anyway" on a variable that looks like a credential (secrets-store.ts).
    if (actionId.startsWith("v:")) {
      const key = actionId.slice(2);
      const session = key ? this.session(key) : undefined;
      const container = interaction.container;
      const channelId = interaction.channel?.id ?? container?.channel_id;
      const responseUrl = interaction.response_url;
      const respond = async (text: string) => {
        if (responseUrl) await fetch(responseUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ replace_original: true, text }) });
      };
      if (key && !session?.ownerId) {
        await respond("That session is gone; nothing was set.");
        return {};
      }
      // Work 112: `!var` in a session's thread is a write to it, from a click as from a message.
      const instructs = key ? await this.instructs(key, userId).catch(() => undefined) : true;
      if (!instructs) {
        await respond(instructs === undefined ? LOOKUP_FAILED_TEXT : driversCommandText("var"));
        return {};
      }
      await this.secrets.confirmVariable(interaction.actions?.[0]?.value ?? "", {
        userId,
        ...(channelId ? { channelId } : {}),
        ...(container?.thread_ts ? { threadTs: container.thread_ts } : {}),
        ...(session?.ownerId ? { session: { key, ownerId: session.ownerId } } : {}),
      }, respond);
      return {};
    }
    return {};
  }

  /**
   * Repositories connected after the host said hello (GitHub connected once the computer is up) reach it
   * without a reconnect: on a drain, at most once a minute by the stored `definitionCheckedAt`, a changed
   * definition goes to the host in a fresh `welcome`. Never throws.
   */
  private async refreshDefinitionIfStale(): Promise<void> {
    if (!this.socket()) return;
    if (Date.now() - Number(this.setting("definitionCheckedAt") ?? 0) < DEFINITION_RECHECK_MS) return;
    await this.refreshDefinition();
  }

  /** Re-read the organization's repositories; a changed definition goes to the host in a fresh `welcome`. Never throws. */
  private async refreshDefinition(): Promise<void> {
    const started = Date.now();
    this.put("definitionCheckedAt", String(started));
    const before = this.setting("definition");
    const definition = await this.definition();
    console.log(JSON.stringify({ level: "info", event: "computer.definition_refreshed", ms: Date.now() - started, changed: !!definition && JSON.stringify(definition) !== before }));
    if (!definition || JSON.stringify(definition) === before || !this.socket()) return;
    const preview = await this.previewWelcome();
    const socket = this.socket();
    if (!socket) return;
    this.send({
      t: "welcome",
      protocol: socketProtocol(socket),
      ...(await this.hostCredentials()),
      people: this.people(),
      definition,
      ...(this.extraMachine() ? { org: this.accountId() } : {}),
      ...preview,
      // The relay is keyed from every welcome, this one too; without it the relay refuses every client.
      ...this.wireWelcome(preview),
    });
  }

  /** A welcome's `wire` (the relay's key, the previews key); warns when there is none. */
  private wireWelcome(preview: { preview?: CalvinPreviewConfig }): { wire?: { key: string } } {
    if (preview.preview) return { wire: { key: preview.preview.key } };
    console.warn(JSON.stringify({ level: "warn", event: "computer.welcome_without_wire_key", accountId: this.setting("accountId") }));
    return {};
  }

  // ------------------------------------------------------------------ host WebSocket

  /** The host's WebSocket upgrade; routes.ts has checked its token for `organizationId`. */
  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return new Response("WebSocket required", { status: 426 });
    }
    const organizationId = new URL(request.url).searchParams.get("organizationId");
    if (!organizationId) return new Response("organizationId required", { status: 400 });
    try {
      this.bindHost(organizationId);
    } catch {
      return new Response("Forbidden", { status: 403 });
    }
    // Work 224: an extra machine's host is held by the organization's main Computer, which has its sessions and
    // everything they read; this object checked that the host is this machine's, and hands the socket on, naming it.
    const extra = this.extraMachine();
    if (extra) {
      const headers = new Headers(request.headers);
      headers.set(EXTRA_MACHINE_HEADER, extra);
      const url = new URL(request.url);
      url.searchParams.set("organizationId", this.accountId());
      return this.mainComputer().fetch(new Request(url, { method: request.method, headers }));
    }
    const machine = request.headers.get(EXTRA_MACHINE_HEADER);
    if (machine !== null && !isExtraMachine(machine)) return new Response("Forbidden", { status: 403 });
    const pair = new WebSocketPair();
    // The city the host's connection entered Cloudflare at rides the socket as a tag, for `host.connected`; an
    // extra machine's host, the machine too.
    this.ctx.acceptWebSocket(pair[1], [...entryTag(request), ...(machine ? [`${MACHINE_TAG}${machine}`] : [])]);
    if (machine === null) {
      this.diagnose("computer.host_accepted");
      this.lastAcceptAt = Date.now();
    }
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  override async webSocketMessage(ws: WebSocket, message: ArrayBuffer | string): Promise<void> {
    let said: { t: string };
    try {
      said = JSON.parse(typeof message === "string" ? message : new TextDecoder().decode(message)) as { t: string };
    } catch {
      return;
    }
    if (said?.t === "hello") return this.hello(ws, said as HelloHead);
    // Nothing is taken before a hello, or from a host closed for its protocol, whose frames under way this build may no longer read.
    if (typeof said?.t !== "string" || standing(ws) !== "usable") return;
    const event = this.read(ws, said);
    if (!event) return;
    // A pool computer runs no sessions: only its hello, and answers to its own token checks (work 081; `model-response` at protocol 5).
    if (event.t !== "probed" && event.t !== "model-response" && isPoolId(this.setting("accountId") ?? "")) return;
    switch (event.t) {
      case "session":
        return this.report(event.report);
      case "disk":
        return this.diskReported(event);
      case "token":
        try {
          this.reply(ws, { t: "token", id: event.id, result: await this.tokenFor(event, hostFeatures(ws).includes("published-bots")) });
        } catch (error) {
          this.reply(ws, { t: "token", id: event.id, error: errorText(error) });
        }
        return;
      case "checked-out":
        this.ctx.waitUntil(this.recordRepositoryUse(event.sessionId, "checkout", () => this.reach.named(event.repos, this.botRunning(event.sessionId))));
        return;
      case "secret-request":
        try {
          // The runner asks the bot's owner instead (design 031 5); this is for one that did not.
          if (await this.publishedBot(event.from)) throw new Error("Only a published bot's owner gives it secrets.");
          await this.secrets.request(event.from, event.req as SecretRequest);
          this.reply(ws, { t: "secret-asked", id: event.id });
        } catch (error) {
          this.reply(ws, { t: "secret-asked", id: event.id, error: errorText(error) });
        }
        return;
      case "connection-request":
        try {
          this.personsOnly(event.from, "Asking for a connection");
          await this.connections.request(event.from, event.req as ConnectionRequest);
          this.reply(ws, { t: "connection-asked", id: event.id });
        } catch (error) {
          this.reply(ws, { t: "connection-asked", id: event.id, error: errorText(error) });
        }
        return;
      case "out-of-credits":
        return this.outOfCredits(event.sessionKey);
      // Work 168: oc-ci's answer to a `ci-*` request (ci-link.ts).
      case "ci-result":
        return this.ci.answered(event);
      // Work 224: an extra machine's host answered `capture`.
      case "captured":
        return this.captured(ws, event);
      // Work 077: the model proxy's answers and reports, relayed by the host.
      case "probed":
        return this.access.models.probed(event.id, event.result, event.error);
      case "model-bound":
        return this.access.models.bound(event.sessionKey, event.mode, event.key ?? event.fingerprint, event.profile);
      // Work 097, protocol 5: what an upstream answered on a session's credential, and the answer to a `model-request`.
      case "model-observed":
        await this.fallbackObserved(event);
        await this.access.models.observed?.(event);
        // Only a refused call can end a seat or renew its token; every model call is reported here.
        return (event.status ?? 0) >= 400 ? this.keepBotSeats() : undefined;
      case "model-response":
        return this.access.models.responded?.(event);
      case "model-health":
        return event.status === "ok" ? this.access.models.health(event) : this.withSeats(this.access.models.health(event));
      case "model-denied":
        return this.access.models.denied(
          // It caps the owner's plan for all their threads, which nobody who talks to their bot may do.
          this.botOf(event.sessionKey) === null ? this.runnerSession(event.sessionKey)?.ownerId : undefined,
          event.fallbackTo,
          this.access.models.harness(event.sessionKey) === "codex" ? "chatgpt" : "anthropic",
        );
      case "preview":
      case "unpreview":
        try {
          this.personsOnly(event.from, "A preview");
          const result = event.t === "preview" ? await this.previews.register(event.from, event.req) : await this.previews.unregister(event.req.name);
          this.reply(ws, { t: "previewed", id: event.id, result });
          this.ctx.waitUntil(this.publishMachine());
        } catch (error) {
          this.reply(ws, { t: "previewed", id: event.id, error: errorText(error) });
        }
        return;
      // Work 084: the session API's frames (session-drain.ts).
      case "journal":
      case "subagent-progress":
      case "api-result":
      case "started":
      case "wake":
      case "delta":
        await this.api.onHostFrame(event);
        return;
      default:
        return;
    }
  }

  override async webSocketClose(ws: WebSocket, code: number, reason?: string): Promise<void> {
    const machine = this.machineOf(ws);
    if (machine !== null) return this.extraHostLeft(ws, machine);
    // Read as a diagnosis: never what fails the close.
    const host = (ws as Partial<WebSocket> | undefined)?.deserializeAttachment?.() as HostAttachment | null | undefined;
    this.diagnose("computer.host_closed", { code, reason: reason ?? null, helloed: !!host?.hostId, connected_ms: host?.connectedAt ? Date.now() - host.connectedAt : null });
    this.telemetry.disconnected(ws, code);
    // A replaced socket closing after its successor said hello must not touch
    // what the successor now owns. Only the first machine's: an extra's host is another host (work 224).
    if (this.ctx.getWebSockets().some((socket) => socket !== ws && socket.readyState === WebSocket.OPEN && this.machineOf(socket) === null)) return;
    // Work 084: API calls waiting on the host fail now; a turn is lost only with its machine, or when the next hello lacks it.
    this.api.onHostClosed();
    await this.hostLeft();
    this.ci.closed();
    // No host, no working session: stop billing now.
    this.billing.closeAll("host_disconnected", Date.now());
    await this.scheduleBilling();
    this.ctx.waitUntil(this.publishMachine());
  }

  /**
   * An extra machine's host went (work 224): what ran there is billed no further. Its machine's lifecycle is its own
   * Computer's (step 4); the first machine's host, the pending API calls and the Computer's state are not touched.
   */
  private async extraHostLeft(ws: WebSocket, machine: string): Promise<void> {
    if (this.ctx.getWebSockets().some((socket) => socket !== ws && socket.readyState === WebSocket.OPEN && this.machineOf(socket) === machine)) return;
    this.billing.closeAll("host_disconnected", Date.now(), (key) => this.hostMachineOfKey(key) === machine);
    await this.scheduleBilling();
  }

  // ------------------------------------------------------------------ extra machines wake and sleep (work 224)

  /**
   * Placement wants a sleeping burst machine (spread.ts `wake`). It wakes only when billing says the organization's
   * prepaid credits pay for its minutes under the month's cap: with no billing to ask, or no credits, it stays asleep
   * and the thread waits for a machine that is up. Asked once per machine in MACHINE_WAKE_DEBOUNCE_MS.
   */
  private async wantMachine(machine: string): Promise<void> {
    const org = this.accountId();
    const key = `machineWanted:${machine}`;
    if (Date.now() - Number(this.setting(key) ?? 0) < MACHINE_WAKE_DEBOUNCE_MS) return;
    this.put(key, String(Date.now()));
    try {
      const refused = await this.machinesRefused();
      if (refused) {
        console.log(JSON.stringify({ level: "info", event: "computer.machine_refused", org, machine, reason: refused }));
        return;
      }
      const woke = await this.actors.computer(machine).wakeMachine(true);
      console.log(JSON.stringify({ level: "info", event: "computer.machine_waking", org, machine, woke }));
    } catch (error) {
      console.warn(JSON.stringify({ level: "warn", event: "computer.machine_wake_failed", org, machine, message: errorText(error) }));
    }
  }

  /** machinesCheck at `at`, unless a nearer one is already due. */
  private async scheduleMachinesCheck(at: number): Promise<void> {
    const due = [...this.ctx.storage.sql.exec<{ at: number }>("SELECT at FROM alarms WHERE purpose = 'machines'")][0]?.at;
    if (due === undefined || due > at) await this.schedule("machines", at);
  }

  /** An always-on machine whose host is not connected: woken, once per MACHINE_WAKE_DEBOUNCE_MS. Paid flat, so billing is not asked. */
  private async keepAwake(machine: string): Promise<void> {
    const key = `machineWanted:${machine}`;
    if (Date.now() - Number(this.setting(key) ?? 0) < MACHINE_WAKE_DEBOUNCE_MS) return;
    this.put(key, String(Date.now()));
    try {
      const woke = await this.actors.computer(machine).wakeMachine(false);
      console.log(JSON.stringify({ level: "info", event: "computer.machine_waking", org: this.accountId(), machine, kind: "alwaysOn", woke }));
    } catch (error) {
      console.warn(JSON.stringify({ level: "warn", event: "computer.machine_wake_failed", org: this.accountId(), machine, message: errorText(error) }));
    }
  }

  /** Why billing refuses an extra machine's minutes now (no credits, cap reached, no billing to ask); undefined when it pays for them. */
  private async machinesRefused(): Promise<string | undefined> {
    const billing = this.env.OPENCOMPUTER_BILLING;
    if (!billing?.machinesAdmission) return "billing_unavailable";
    try {
      const { capUsd } = await this.actors.org().machinesSettings();
      const admission = await billing.machinesAdmission(this.accountId(), capUsd);
      return admission.allowed ? undefined : (admission.reason ?? "refused");
    } catch (error) {
      return `billing_error: ${errorText(error)}`;
    }
  }

  /** Extra machine only: its VM is made, or woken from its disks. */
  async wakeMachine(billed = true): Promise<boolean> {
    if (!this.extraMachine()) throw new Error("not an extra machine");
    const state = this.lifecycle.row()?.state;
    if (state && state !== "parked" && state !== "parking" && state !== "deleted" && state !== "failed") return true;
    // A burst machine's minutes count from here, waking included (machine/minutes.ts). A period still open (a wake
    // while parking) goes on; reported minutes are never counted twice.
    // A period that ended and still owes its last report is sent first; if billing cannot take it yet, this wake
    // is not counted (under, never over: minutes are never billed for a machine that was asleep).
    if (billed && this.setting("machineAwake") && (JSON.parse(this.setting("machineAwake")!) as AwakePeriod).endedAt !== undefined) await this.machineMinutes();
    if (billed && !this.setting("machineAwake")) {
      this.put("machineAwake", JSON.stringify({ wokeAt: Date.now(), reported: 0 } satisfies AwakePeriod));
      await this.schedule("machine-minutes", Date.now() + MACHINE_MINUTES_EVERY_MS);
    }
    const reply = await this.ensureComputer(this.accountId());
    return reply.status < 400;
  }

  /**
   * Extra machine only: reports the awake period's whole minutes to billing (step 6), every MACHINE_MINUTES_EVERY_MS
   * while awake and once more when the VM is gone. A report billing does not take is tried at the next one: the
   * minutes stay owed, never dropped.
   */
  private async machineMinutes(): Promise<void> {
    const raw = this.setting("machineAwake");
    if (!this.extraMachine() || !raw) return;
    const now = Date.now();
    const gone = asleep(this.lifecycle.row()?.state as ComputerState | undefined);
    // The period ends when the VM is first seen gone (the lifecycle alarm looks at once), and stays ended.
    const period: AwakePeriod = { ...(JSON.parse(raw) as AwakePeriod) };
    if (gone && period.endedAt === undefined) period.endedAt = now;
    const at = period.endedAt ?? now;
    // A report not taken is sent again as it was, so billing's ledger and Autumn hold the same minutes.
    const toMinute = period.pending ?? minutesDue(period, at, gone).toMinute;
    const org = this.accountId();
    const machine = this.machineId();
    let next = period;
    if (toMinute !== null) {
      this.put("machineAwake", JSON.stringify({ ...period, pending: toMinute } satisfies AwakePeriod));
      const usage = { machine, wokeAt: period.wokeAt, fromMinute: period.reported, toMinute };
      try {
        const billing = this.env.OPENCOMPUTER_BILLING;
        if (!billing?.machineUsage) throw new Error("billing cannot take machine minutes");
        const reply = await billing.machineUsage(org, usage);
        next = { wokeAt: period.wokeAt, reported: toMinute, ...(period.endedAt !== undefined ? { endedAt: period.endedAt } : {}) };
        this.put("machineAwake", JSON.stringify(next));
        console.log(JSON.stringify({ level: "info", event: "computer.machine_minutes", org, ...usage, costUsd: reply.costUsd }));
      } catch (error) {
        console.error(JSON.stringify({ level: "error", event: "computer.machine_minutes_failed", org, ...usage, message: errorText(error) }));
        await this.schedule("machine-minutes", now + 60_000);
        return;
      }
    }
    // Gone, with every minute reported: the period is over. Gone with more owed: reported at once.
    if (gone && minutesDue(next, at, true).toMinute === null) this.remove("machineAwake");
    else if (next === period && period.endedAt !== undefined) this.put("machineAwake", JSON.stringify(period));
    else await this.schedule("machine-minutes", gone ? now : now + MACHINE_MINUTES_EVERY_MS);
  }


  /** Extra machine only: parks a ready VM (the first machine's Computer asks once its host captured every thread). */
  async sleepMachine(): Promise<boolean> {
    if (!this.extraMachine()) throw new Error("not an extra machine");
    return this.lifecycle.park();
  }

  /**
   * The first machine's look at its extras' hosts, every few minutes while any is connected: a burst machine idle
   * 15 minutes, or any machine billing no longer pays for once its turns end, is asked to capture (extraParking).
   * Only a host that advertises `capture` is asked; one that does not never sleeps.
   */
  private async machinesCheck(): Promise<void> {
    if (this.extraMachine()) return;
    const hosts = this.extraHosts();
    const all = this.machinesNow() ?? [];
    // Always-on machines (step 5) are paid flat monthly before Org counts them (http/api/settings-patch.ts): one whose
    // host is not connected is woken, with no credits asked, and looked at again until it is.
    const alwaysOn = all.filter((m) => m.kind === "alwaysOn" && m.id !== null);
    for (const m of alwaysOn) if (!m.awake) this.ctx.waitUntil(this.keepAwake(m.id!));
    if (!hosts.length && !alwaysOn.length) return;
    const listed = new Map(all.map((m) => [m.id, m]));
    const now = Date.now();
    let refused: string | undefined | null = null;
    let next = now + MACHINES_CHECK_MS;
    for (const ws of hosts) {
      const machine = this.machineOf(ws)!;
      const m = listed.get(machine);
      const kind = m?.kind === "alwaysOn" || m?.kind === "burst" ? m.kind : "unused";
      if (kind !== "alwaysOn" && refused === null) refused = await this.machinesRefused();
      const decision = extraParking({
        kind,
        state: "ready",
        hostConnected: true,
        busySessions: m?.busy ?? 0,
        lastActivityAt: this.machineActivity(machine, ws),
        now,
        refused: refused !== null && refused !== undefined,
      });
      if (decision.recheckAt !== null) next = Math.min(next, Math.max(decision.recheckAt, now + 60_000));
      if (!decision.capture) continue;
      const asked = this.setting(`captureAsked:${machine}`);
      if (asked && now - Number(asked.split(":")[0]) < CAPTURE_WAIT_MS) continue;
      if (!hostFeatures(ws).includes("capture")) {
        console.warn(JSON.stringify({ level: "warn", event: "computer.capture_unsupported", org: this.accountId(), machine }));
        continue;
      }
      const id = `${now}:${crypto.randomUUID()}`;
      this.put(`captureAsked:${machine}`, id);
      console.log(JSON.stringify({ level: "info", event: "computer.capture_asked", org: this.accountId(), machine, kind, ...(refused ? { refused } : {}) }));
      this.reply(ws, { t: "capture", id });
    }
    await this.schedule("machines", next);
  }

  /**
   * A host's answer to `capture`. Every thread captured and the machine still idle: it sleeps. Anything not captured:
   * it stays awake (its disk may hold the only copy of a thread) and is asked again in CAPTURE_RETRY_MS.
   */
  private async captured(ws: WebSocket, event: Extract<CalvinHostToGateway, { t: "captured" }>): Promise<void> {
    const machine = this.machineOf(ws);
    if (machine === null) return;
    const key = `captureAsked:${machine}`;
    if (this.setting(key) !== event.id) return;
    this.ctx.storage.sql.exec("DELETE FROM settings WHERE key = ?", key);
    const org = this.accountId();
    const not = Array.isArray(event.not) ? event.not.filter((n): n is string => typeof n === "string") : ["an answer this gateway does not read"];
    if (not.length) {
      console.warn(JSON.stringify({ level: "warn", event: "computer.capture_failed", org, machine, not: not.slice(0, 20) }));
      this.put(key, `${Date.now() + CAPTURE_RETRY_MS - CAPTURE_WAIT_MS}:retry`);
      return;
    }
    const busy = (this.machinesNow() ?? []).find((m) => m.id === machine)?.busy ?? 0;
    if (busy > 0) return;
    const slept = await this.actors.computer(machine).sleepMachine();
    console.log(JSON.stringify({ level: "info", event: "computer.machine_sleeping", org, machine, slept }));
  }

  /** When an extra machine last did anything: its sessions' last change, or its host's connection (a machine just woken). */
  private machineActivity(machine: string, ws: WebSocket): number {
    const last = [...this.ctx.storage.sql.exec<{ at: number | null }>("SELECT MAX(updated_at) AS at FROM sessions WHERE host_machine = ?", machine)][0]?.at ?? 0;
    const connectedAt = (ws.deserializeAttachment() as HostAttachment | null)?.connectedAt ?? 0;
    return Math.max(last, connectedAt);
  }

  /** The extra machine a session's runner is on (work 224), by its runner key; null: the first machine. */
  private hostMachineOfKey(key: string): string | null {
    return [...this.ctx.storage.sql.exec<{ m: string | null }>("SELECT host_machine AS m FROM sessions WHERE runner_key = ?", key)][0]?.m ?? null;
  }

  private get bridgeRows(): BridgeRows {
    return { byId: (sessionId) => this.api.row(sessionId), byKey: (key) => this.api.rowByKey(key) };
  }

  /**
   * A frame in the shape this object reads, by the format its socket was welcomed with; undefined when there is nothing
   * more to do with it. Nothing is awaited here: a frame below 9 is returned as it came.
   */
  private read(ws: WebSocket, said: { t: string }): CalvinHostToGateway | undefined {
    if (socketProtocol(ws) < SESSION_PROTOCOL) return said as CalvinHostToGateway;
    // A replaced socket's last frames: its successor speaks for the host now, and a request here has nobody to answer.
    if (ws.readyState !== WebSocket.OPEN) return undefined;
    const decoded = decode(said, this.bridgeRows);
    if ("frame" in decoded) return decoded.frame;
    if ("refused" in decoded) {
      console.warn(JSON.stringify({ level: "warn", event: "computer.host_frame_refused", t: said.t, reason: decoded.refused }));
      if (decoded.answer) this.reply(ws, decoded.answer);
    } else this.ctx.waitUntil(this.cleanPreview(ws, decoded.cleanup));
    return undefined;
  }

  /** A removed sandbox's preview, released while it is still that sandbox's (protocol 9's `preview-cleanup`). */
  private async cleanPreview(ws: WebSocket, { id, name, registered }: Extract<HostToGateway9, { t: "preview-cleanup" }>): Promise<void> {
    const was = !registered ? {} : "port" in registered ? { port: registered.port } : { key: "runnerKey" in registered ? registered.runnerKey : this.api.row(registered.sessionId)?.key };
    let answer: Extract<GatewayToHost9, { t: "preview-cleaned" }>;
    try {
      answer = { t: "preview-cleaned", id, outcome: await this.previews.cleanup(name, was) };
    } catch (error) {
      answer = { t: "preview-cleaned", id, error: errorText(error) };
    }
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(answer));
    if (answer.outcome === "released") this.ctx.waitUntil(this.publishMachine());
  }

  private async hello(ws: WebSocket, head: HelloHead): Promise<void> {
    // What it speaks is judged before anything it reports is read or anything here changes. Protocol 6 (tracks and
    // threads) or more; a host that says less upgrades first.
    const { protocol } = head;
    if (!(typeof protocol === "number" && protocol >= CALVIN_PROTOCOL_MIN)) {
      console.warn(JSON.stringify({ level: "warn", event: "computer.host_upgrade_required", hostId: head.hostId, version: head.version, protocol }));
      ws.close(UPGRADE_REQUIRED, "upgrade required");
      return;
    }
    if (!Number.isInteger(protocol) || protocol > CALVIN_PROTOCOL_VERSION) {
      console.error(JSON.stringify({ level: "error", event: "computer.host_ahead_of_gateway", hostId: head.hostId, version: head.version, protocol }));
      ws.close(GATEWAY_TOO_OLD, "gateway too old");
      return;
    }
    const machine = this.machineOf(ws);
    // An extra machine's host (work 224) is new: it speaks sessions (9) or it upgrades first.
    if (machine !== null && protocol < SESSION_PROTOCOL) {
      ws.close(UPGRADE_REQUIRED, "upgrade required");
      return;
    }
    const decoded = protocol >= SESSION_PROTOCOL ? decode(head, this.bridgeRows) : { frame: head as CalvinHostToGateway };
    if (!("frame" in decoded) || decoded.frame.t !== "hello") return;
    const event = decoded.frame;
    if (machine !== null) return this.extraHello(ws, event, machine, protocol);
    // The host dialed: the start's bound is met.
    this.hostDialed(true);
    // A reconnect replaces the host's old socket, which may be half-open.
    const previous = this.telemetry.previousConnection(ws, this.ctx.getWebSockets());
    const replaced = this.ctx.getWebSockets().filter((socket) => socket !== ws && this.machineOf(socket) === null);
    this.diagnose("computer.host_hello", { replaced: replaced.length, host_version: head.version ?? null });
    for (const socket of replaced) socket.close(4001, "replaced");
    const features = Array.isArray(event.features) ? event.features.filter((f): f is string => typeof f === "string").slice(0, 32) : undefined;
    ws.serializeAttachment({
      hostId: event.hostId,
      version: event.version,
      connectedAt: Date.now(),
      hostProtocol: protocol,
      format: protocol,
      ...(features ? { features } : {}),
      welcomed: false,
    } satisfies HostAttachment);
    // A pool slot's hello isn't the organization's computer's: its own hello as the organization comes after the claim.
    if (!isPoolId(this.setting("accountId") ?? "")) this.recordHostFeatures(features ?? []);
    // The host lists its model proxy's profiles; without them (the proxy is down) the last list stands.
    const profiles = helloProfiles(event.profiles);
    if (profiles) this.recordHostProfiles(profiles);
    this.telemetry.connected(event.version, previous, this.ctx.getTags(ws));
    const accountId = this.setting("accountId") ?? "";
    if (isPoolId(accountId)) return this.poolHello(ws, accountId);
    if (selfManagedVms(this.env)) {
      // Work 105: the operator's VM connecting is what makes the computer: its row is `ready` from here,
      // whether or not Slack was installed first, and threads told it was offline may be told again next time.
      await this.lifecycle.create(accountId, { size: sizeFor(this.env, "default"), diskGiB: defaultDiskGiB(this.env) });
      this.ctx.storage.sql.exec("DELETE FROM notices WHERE kind = 'offline'");
    }
    this.lifecycle.noteHostSeen();
    const assignedAt = this.setting("assignPendingSince");
    if (assignedAt) {
      console.log(
        JSON.stringify({ level: "info", event: "computer.pool_assign_acknowledged", accountId, poolId: this.setting("assignPoolSlot"), ms: Date.now() - Number(assignedAt) }),
      );
      this.remove("assignPendingSince", "assignPoolSlot");
    }
    // The stored definition, refreshed after the welcome (work 058); only a first hello waits for GitHub.
    const stored = this.setting("definition");
    const definition = stored ? (JSON.parse(stored) as WorkspaceDefinition) : await this.definition();
    const preview = await this.previewWelcome();
    const welcome: CalvinGatewayToHost = {
      t: "welcome",
      protocol,
      ...(await this.hostCredentials()),
      people: this.people(),
      ...(definition ? { definition } : {}),
      ...(this.extraMachine() ? { org: this.accountId() } : {}),
      ...(await this.telemetry.credential(event.hostId)),
      ...preview,
      // The relay verifies X-Wire-Auth with the previews key.
      ...this.wireWelcome(preview),
    };
    // Replaced or gone while this was read: what it reported is no longer what runs, and its successor's hello says what is.
    if (ws.readyState !== WebSocket.OPEN) return;
    this.api.runnersAre(event.sessions ?? [], null);
    this.sendOn(ws, welcome);
    // The API sees the host only once it has its welcome (and the wire key in it).
    this.markWelcomed(ws);
    if (stored) this.ctx.waitUntil(this.refreshDefinition());
    // The organization's first hello (or one after Cloudflare failed): make its tunnel; the host hears when it is ready.
    // Work 084: the wire's key records name the tunnel, so they follow it.
    if (this.previews.config()) this.ctx.waitUntil(this.previews.ensureTunnel().then(() => this.keys.rewriteAll()));
    // Work 084: the relay's access lists, and a look for writers lost while the host was away.
    this.api.onHello(event.journals, hostFeatures(ws).includes("journal-retired") ? (frame) =>
      this.socket() === ws && this.sendOn(ws, frame) : undefined);
    // Tracks and threads: Org's access lists and knowledge repository, the Slack actor's people and credentials.
    this.ctx.waitUntil(this.readOrg());
    this.ctx.waitUntil(this.readSlack());
    this.ctx.waitUntil(this.publishMachine());
    // The host starts over: what it reports working now is billed from now;
    // whatever the previous socket left open ends here.
    // Its own sessions only: an extra machine's are its host's (work 224).
    if (!(await this.hostStartsOver(ws, event.sessions ?? [], null))) return;
    // Work 077: a restarted host and proxy have no tokens; its sessions on a seat (or refused) get their routes again.
    await this.access.models.helloed((event.sessions ?? []).map((report) => report.key)).catch((error) =>
      console.error(JSON.stringify({ level: "error", event: "computer.model_hello_push_failed", message: errorText(error) })),
    );
    await this.keepBotSeats();
    await this.scheduleBilling();
    // A host saying hello during a resize is the VM back on its new size: look
    // now rather than at the next poll (POLL_MS), so the queued messages go.
    if (this.lifecycle.row()?.state === "resizing") await this.schedule("lifecycle", Date.now());
    // A claimed or woken computer may want its plan's bigger size.
    await this.schedule("size", Date.now());
  }

  /**
   * A host starts over (its hello): what it reports working now is billed from now, and a runner of its machine it no
   * longer reports is `stopped`, so the recovery tick closes a turn it left open. Only that machine's sessions (work
   * 224). False: the socket went meanwhile.
   */
  private async hostStartsOver(ws: WebSocket, sessions: CalvinSessionReport[], machine: string | null): Promise<boolean> {
    this.billing.closeAll("host_reconnected", Date.now(), (key) => this.hostMachineOfKey(key) === machine);
    const reported = JSON.stringify(sessions.map((report) => report.key));
    this.ctx.storage.sql.exec(
      "UPDATE sessions SET status = 'stopped' WHERE status IN ('starting', 'busy') AND host_machine IS ? AND runner_key NOT IN (SELECT value FROM json_each(?))",
      machine,
      reported,
    );
    // Nor are its subagents: a count it never reports again would keep the computer busy forever.
    this.ctx.storage.sql.exec(
      "UPDATE sessions SET subagents = 0 WHERE subagents > 0 AND host_machine IS ? AND runner_key NOT IN (SELECT value FROM json_each(?))",
      machine,
      reported,
    );
    for (const report of sessions) {
      if (ws.readyState !== WebSocket.OPEN) return false;
      await this.report(report);
    }
    return true;
  }

  /**
   * An extra machine's host (work 224): welcomed with the organization's credentials, people and definition, and the
   * organization's id (`org`), for the sessions placed on it. What is the first machine's stays so: its lifecycle,
   * previews and tunnel, CI, the host's features and profiles the Computer keeps, and Org's and Slack's reads.
   */
  private async extraHello(ws: WebSocket, event: Extract<CalvinHostToGateway, { t: "hello" }>, machine: string, protocol: number): Promise<void> {
    for (const socket of this.ctx.getWebSockets()) if (socket !== ws && this.machineOf(socket) === machine) socket.close(4001, "replaced");
    const features = Array.isArray(event.features) ? event.features.filter((f): f is string => typeof f === "string").slice(0, 32) : undefined;
    ws.serializeAttachment({
      hostId: event.hostId,
      version: event.version,
      connectedAt: Date.now(),
      hostProtocol: protocol,
      format: protocol,
      ...(features ? { features } : {}),
      welcomed: false,
    } satisfies HostAttachment);
    const stored = this.setting("definition");
    const definition = stored ? (JSON.parse(stored) as WorkspaceDefinition) : undefined;
    const welcome: CalvinGatewayToHost = {
      t: "welcome",
      protocol,
      ...(await this.hostCredentials()),
      people: this.people(),
      ...(definition ? { definition } : {}),
      org: this.accountId(),
      ...(await this.telemetry.credential(event.hostId)),
      // No `preview`: the first machine's tunnel is not this one's (a second connector would take half its traffic).
      // The relay's key, so it takes what reaches it.
      ...this.wireWelcome(await this.previewWelcome()),
    };
    if (ws.readyState !== WebSocket.OPEN) return;
    this.api.runnersAre(event.sessions ?? [], machine);
    this.sendOn(ws, welcome);
    this.markWelcomed(ws);
    // Its sleep is looked at from now on (machinesCheck); a nearer look already due stays.
    await this.scheduleMachinesCheck(Date.now() + MACHINES_CHECK_MS);
    this.api.onHello(event.journals, hostFeatures(ws).includes("journal-retired") ? (frame) => this.hostOf(machine) === ws && this.sendOn(ws, frame) : undefined);
    if (!(await this.hostStartsOver(ws, event.sessions ?? [], machine))) return;
    await this.access.models.helloed((event.sessions ?? []).map((report) => report.key)).catch((error) =>
      console.error(JSON.stringify({ level: "error", event: "computer.model_hello_push_failed", machine, message: errorText(error) })),
    );
    await this.scheduleBilling();
  }

  /**
   * A pool computer's host: welcomed with no credentials, people or
   * definition (it runs no sessions), and the pool told it is warm. Handed
   * over already: it missed its `assign`, so it gets it again.
   */
  private async poolHello(ws: WebSocket, poolId: string): Promise<void> {
    const assignTo = this.setting("assignTo");
    if (assignTo && this.lifecycle.row()?.state === "transferred") {
      ws.send(JSON.stringify(await this.assignMessage(assignTo)));
      console.warn(JSON.stringify({ level: "warn", event: "computer.pool_assign_resent", poolId, accountId: assignTo }));
      return;
    }
    this.lifecycle.noteHostSeen();
    this.sendOn(ws, { t: "welcome", protocol: socketProtocol(ws), credentials: { slackBotToken: "", slackBotUserId: "" }, people: [] });
    this.markWelcomed(ws);
    if (this.lifecycle.row()?.state === "ready") {
      this.ctx.waitUntil(
        this.poolObject()
          .poolHostConnected(poolId)
          .catch((error: unknown) => console.warn(JSON.stringify({ level: "warn", event: "computer.pool_notify_failed", poolId, message: errorText(error) }))),
      );
    }
  }

  private async report(report: CalvinSessionReport): Promise<void> {
    // `sdk_session_id` is read back in one place, session-drain.ts `spec`: it goes on every spec, so a runner started later resumes.
    this.ctx.storage.sql.exec(
      `UPDATE sessions SET sdk_session_id = COALESCE(?, sdk_session_id), fork_path = COALESCE(?, fork_path),
              mode = COALESCE(?, mode), model = COALESCE(?, model), speed = COALESCE(?, speed), status = ?, updated_at = ?
       WHERE runner_key = ?`,
      report.sdkSessionId || null,
      report.forkPath ?? null,
      report.mode ?? null,
      report.model ?? null,
      report.speed === "fast" || report.speed === "standard" ? report.speed : null,
      report.status,
      Date.now(),
      report.key,
    );
    this.api.reported(report);
    if (report.status === "busy" || report.status === "starting") this.noteActivity();
    this.billing.report(report.key, report.status, Date.now());
    await this.scheduleBilling();
  }

  /** Sessions running now, with their conversations and last activity (pushes go to these). */
  private liveSessions(): ModelSession[] {
    return [...this.ctx.storage.sql.exec<{ key: string; status: string; activeAt: number }>(
      "SELECT runner_key AS key, status, updated_at AS activeAt FROM sessions WHERE status IN ('starting', 'idle', 'busy')",
    )].flatMap((row) => {
      const session = this.modelSession(row.key);
      return session ? [{ ...session, status: row.status, activeAt: row.activeAt }] : [];
    });
  }

  /**
   * Subscription refreshes, disconnects and host reconnects include API sessions too. Never a published bot's: what
   * model access does with a session, and tells about it, follows a person's rules. A bot's is `routeBot`'s and
   * `keepBotSeats`'s alone.
   */
  private modelSession(key: string): ModelSession | undefined {
    if (this.botOf(key) !== null) return undefined;
    const slack = this.runnerSession(key);
    if (slack) return slack;
    const row = this.api.row(key);
    const ownerId = row?.ownerUserId ? apiSubscriptionOwner(this.access, row.ownerUserId, this.userOf) : undefined;
    return row && ownerId ? { key: row.key, ownerId, channelId: row.channelId, threadTs: row.threadTs } : undefined;
  }

  /** The connected host's socket: one whose hello was taken, at the minimum or above. The first machine's: an extra's is `hostOf`'s. */
  private socket(): WebSocket | undefined {
    return this.hostOf(null);
  }

  /**
   * The organization's machines as placement sees them (work 224, machine/spread.ts): Org's list as last read, which
   * of them have a host here now, and each one's busy threads. Undefined on an extra machine's own Computer, or
   * before the organization has any extra: nothing to place.
   */
  private machinesNow(): MachineNow[] | undefined {
    if (this.extraMachine()) return undefined;
    const stored = this.setting("machines");
    const listed = stored ? (JSON.parse(stored) as OrgMachine[]) : [];
    if (listed.length < 2) return undefined;
    const busy = new Map<string | null, number>();
    for (const { m, n } of this.ctx.storage.sql.exec<{ m: string | null; n: number }>(
      "SELECT host_machine AS m, COUNT(*) AS n FROM sessions WHERE status IN ('starting', 'busy') OR subagents > 0 GROUP BY host_machine",
    )) busy.set(m, n);
    return listed.map((machine) => {
      const id = machine.n === 1 ? null : machine.id;
      return { id, n: machine.n, kind: machine.kind, awake: this.hostOf(id) !== undefined, busy: busy.get(id) ?? 0 };
    });
  }

  /**
   * The Machines tab (work 224 step 7): each of the organization's machines as the first machine's Computer sees it
   * now, whether its host is here and its busy threads. Org's list as last read; the first machine alone before any extra.
   */
  async machinesView(): Promise<Array<{ n: number; awake: boolean; busy: number }>> {
    if (this.extraMachine()) throw new Error("not the organization's first machine");
    const now = this.machinesNow();
    if (now) return now.map(({ n, awake, busy }) => ({ n, awake, busy }));
    const busy = [...this.ctx.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM sessions WHERE status IN ('starting', 'busy') OR subagents > 0")][0]?.n ?? 0;
    return [{ n: 1, awake: this.hostOf(null) !== undefined, busy }];
  }

  /** The extra machine a host socket is (work 224), or null for the organization's first machine. */
  private machineOf(ws: WebSocket): string | null {
    let tags: string[];
    try {
      tags = this.ctx.getTags(ws);
    } catch {
      // Not a socket this object accepted (a stand-in): the first machine's, as every socket was before.
      return null;
    }
    const tag = tags.find((t) => t.startsWith(MACHINE_TAG));
    return tag ? tag.slice(MACHINE_TAG.length) : null;
  }

  /** The usable host socket of a machine: null, the first machine; else an extra's `mc_` id. */
  private hostOf(machine: string | null): WebSocket | undefined {
    return this.ctx.getWebSockets().find((socket) => socket.readyState === WebSocket.OPEN && standing(socket) === "usable" && this.machineOf(socket) === machine);
  }

  /** The usable host sockets of the extra machines (work 224). */
  private extraHosts(): WebSocket[] {
    return this.ctx.getWebSockets().filter((socket) => socket.readyState === WebSocket.OPEN && standing(socket) === "usable" && this.machineOf(socket) !== null);
  }

  /** Where a frame goes (work 224): its session's machine; the organization's people and credentials to every machine; else the first. */
  private frameMachine(command: CalvinGatewayToHost): string | null | "every" {
    if (command.t === "people" || command.t === "credentials" || command.t === "refresh-clones" || command.t === "revoked") return "every";
    const c = command as { sessionId?: unknown; sessionKey?: unknown; session?: { key?: unknown }; access?: { sessionId?: unknown } };
    const id = typeof c.sessionId === "string" ? c.sessionId : typeof c.access?.sessionId === "string" ? c.access.sessionId : undefined;
    const key = typeof c.sessionKey === "string" ? c.sessionKey : typeof c.session?.key === "string" ? c.session.key : undefined;
    if (id === undefined && key === undefined) return null;
    const row = id !== undefined
      ? [...this.ctx.storage.sql.exec<{ m: string | null }>("SELECT host_machine AS m FROM sessions WHERE session_id = ?", id)][0]
      : [...this.ctx.storage.sql.exec<{ m: string | null }>("SELECT host_machine AS m FROM sessions WHERE runner_key = ?", key!)][0];
    return row?.m ?? null;
  }

  private send(command: CalvinGatewayToHost): boolean {
    const machine = this.frameMachine(command);
    if (machine !== "every") return this.sendTo(this.hostOf(machine), command);
    const sent = this.sendTo(this.socket(), command);
    for (const socket of this.extraHosts()) this.sendTo(socket, command);
    return sent;
  }

  private sendTo(socket: WebSocket | undefined, command: CalvinGatewayToHost): boolean {
    if (!socket) return false;
    // At 9 the welcome comes first: what is sent before it would be read by a host that does not know yet it is taken.
    if (socketProtocol(socket) >= SESSION_PROTOCOL && !welcomed(socket)) return false;
    return this.sendOn(socket, command);
  }

  /** The one place a session's frame is written to a socket, in the format it was welcomed with. False: not sayable in it, so not sent. */
  private sendOn(ws: WebSocket, command: CalvinGatewayToHost): boolean {
    const old = socketProtocol(ws) < SESSION_PROTOCOL;
    const features = hostFeatures(ws);
    const refused = botRefusal(command, features);
    if (old && !refused) {
      ws.send(JSON.stringify(asSlackHasIt(command)));
      return true;
    }
    const encoded = refused ? { refused } : encode(command, this.bridgeRows, features);
    if ("refused" in encoded) {
      console.error(JSON.stringify({ level: "error", event: "computer.frame_refused", t: command.t, reason: encoded.refused }));
      return false;
    }
    ws.send(JSON.stringify(encoded.frame));
    return true;
  }

  /**
   * The answer to a request that came on `ws`. At 9 it goes there or nowhere: a host's next connection did not ask.
   * A host below 9 keeps waiting across a reconnect, so its answer goes to the socket it has now.
   */
  private reply(ws: WebSocket, command: CalvinGatewayToHost): void {
    if (socketProtocol(ws) < SESSION_PROTOCOL) this.send(command);
    else if (ws.readyState === WebSocket.OPEN) this.sendOn(ws, command);
  }

  /**
   * What a `welcome` or a `credentials` frame carries: the host's credentials
   * and `models`, the route of a session whose delivery names
   * none. `credentials.resolved` on `t` (or its own emitter), with where the
   * model key came from.
   */
  private async hostCredentials(telemetry?: GatewayTelemetry, known?: Awaited<ReturnType<SlackRpc["forHost"]>>["slack"]): Promise<Pick<Extract<CalvinGatewayToHost, { t: "credentials" }>, "credentials" | "models">> {
    return this.telemetry.within(telemetry, async (t) => {
      const span = t.start("credentials.resolved");
      try {
        const { key, source } = await this.organizationModelKey();
        const model = await this.managedModel(key);
        if (model.fallback) console.warn(JSON.stringify({ level: "warn", event: "computer.model_key_fallback", accountId: this.setting("accountId") }));
        // The bot token is the Slack actor's: asked for each time, never stored here.
        const slack = known !== undefined ? known : await this.slackForHost();
        const credentials = {
          slackBotToken: slack?.botToken ?? "",
          slackBotUserId: slack?.botUserId ?? "",
          ...(slack?.teamId ? { teamId: slack.teamId } : {}),
          ...model.credentials,
        };
        span.end({ outcome: "completed", data: { source } });
        return { credentials, ...(model.route.mode === "managed" ? {} : { models: { [DEFAULT_HARNESS]: model.route } }) };
      } catch (error) {
        span.end({ outcome: "failed", error_type: "unknown" });
        throw error;
      }
    });
  }

  /** Billing says the organization is on the free plan (a pool slot is not). */
  private async freePlanKnown(): Promise<boolean> {
    if (isPoolId(this.setting("accountId") ?? "")) return false;
    const { plan, known } = await this.knownPlan();
    return known && plan === "free";
  }

  /** The organization's managed models: no key in the host's credentials; the profile route that carries it, or a refusal. */
  private async managedModel(key: string | null, orgKey?: string | null, refusal = freePlanRefusal(publicOrigin(this.env))): Promise<{ credentials: ModelCredentials; route: ModelRoute; fallback: boolean }> {
    // A free organization (trial, or no plan) never runs on the managed models, whatever its key (2026-12-01):
    // the route is a refusal that says to connect a plan. Billing that cannot answer counts as paid (plan.ts).
    const { plan, known } = isPoolId(this.setting("accountId") ?? "") ? { plan: "paid", known: false } : await this.knownPlan();
    const freePlan = known && plan === "free" ? refusal : undefined;
    return { credentials: {}, ...(await managedModelRoute(key, this.env, this.liveHost()?.profiles, freePlan, orgKey === undefined ? await this.orgModelKey() : orgKey)) };
  }

  /** What the organization connected for itself, a plan or an API key, in its order, for a published bot's harness; undefined when none can serve. */
  private async orgRoute(harness: CalvinHarness): Promise<ModelRoute | undefined> {
    return harness === "codex" ? this.orgCodexRoute() : orgClaudeRoute(this.liveHost()?.profiles, await this.orgModelKey("anthropic"));
  }

  /** The platform's models for a published bot, which its organization's credits pay for: Claude only, as its plan, credits and policy allow. */
  private async platformRouteForBot(harness: CalvinHarness): Promise<ModelRoute> {
    if (harness === "codex") return { mode: "refuse", reason: "This bot runs GPT models on a ChatGPT plan or OpenAI API key of its organization's, or on its owner's ChatGPT plan, and none can serve it now." };
    if (this.platformModelsOff()) return { mode: "refuse", reason: "This organization keeps its sessions off OpenComputer's models, and no Claude plan or Anthropic API key of its own, nor a Claude plan of this bot's owner, can serve the bot now." };
    // Its turn may have been admitted for a plan that then could not serve.
    if (!(await this.admission()).deliver) return { mode: "refuse", reason: BOT_FREE_PLAN_REFUSAL };
    return (await this.managedModel((await this.organizationModelKey()).key, null, BOT_FREE_PLAN_REFUSAL)).route;
  }

  /** `!claude fallback none`: kept by the subscriptions overlay's table; a build without it has no such policy. */
  private platformModelsOff(): boolean {
    const sql = this.ctx.storage.sql;
    if (![...sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'model_policy'")].length) return false;
    return [...sql.exec("SELECT 1 FROM model_policy WHERE id = 1 AND fallback = 'none'")].length > 0;
  }

  /** A published bot's `start` or turn: refused when the bot takes no message now, else on what `routeBotSession` finds. */
  private async routeBot(session: CalvinSessionSpec): Promise<RoutedApiSession> {
    const sessionId = this.sessionIdOf(session.key);
    const owner = sessionId ? await this.actors.org().ownerOfBot(sessionId) : null;
    if (owner === null) {
      return { session, refused: true, error: { code: "forbidden", status: 403, message: "This bot is not taking messages." } };
    }
    const routed = await routeBotSession(
      {
        access: this.access,
        owner,
        userOf: this.userOf,
        organization: (harness) => this.orgRoute(harness),
        platform: (harness) => this.platformRouteForBot(harness),
        platformSpent: () => Date.now() - Number(this.setting("platformSpentAt") ?? 0) < PLATFORM_SPENT_MS,
        seated: (own) => this.seatBot(session.key, own ? owner : null),
        send: (frame) => this.send(frame),
      },
      session,
    );
    this.routeResolved(session, routed);
    return routed;
  }

  /** `member`: the owner whose plan the bot runs on; null when on none. */
  private seatBot(key: string, member: string | null): void {
    this.ctx.storage.sql.exec("UPDATE sessions SET model_seat = ? WHERE runner_key = ? AND model_seat IS NOT ?", member, key, member);
  }

  /** Model access did something that may have changed a member's plan: the bots running on one follow. */
  private async withSeats<T>(change: Promise<T>): Promise<T> {
    const done = await change;
    await this.keepBotSeats();
    return done;
  }

  /**
   * The live published bots on their owner's plan, once a plan or the host changed: each is sent its route again, for a
   * renewed token or a host that lost it, or refused where that plan is no longer its owner's or cannot serve. Never
   * moved to another: its next turn's `routeBot` looks for one. The same route again changes nothing at the host.
   */
  private async keepBotSeats(): Promise<void> {
    type Seated = { key: string; seat: string | null; model: string | null };
    const seated = (key?: string) =>
      [...this.ctx.storage.sql.exec<Seated>(
        "SELECT runner_key AS key, model_seat AS seat, model FROM sessions WHERE bot IS NOT NULL AND model_seat IS NOT NULL AND status IN ('starting', 'idle', 'busy') AND runner_key = COALESCE(?, runner_key)",
        key ?? null,
      )];
    for (const was of seated()) {
      try {
        const sessionId = this.sessionIdOf(was.key);
        const harness = harnessOf(this.access, was);
        const owner = sessionId ? await this.actors.org().ownerOfBot(sessionId) : null;
        const own = owner === was.seat ? await botOwnersRoute(this.access, was.key, owner, harness, this.userOf, "go") : undefined;
        // A turn routed it meanwhile: that is what it runs on.
        const now = seated(was.key)[0];
        if (!now || now.seat !== was.seat || harnessOf(this.access, now) !== harness) continue;
        const sent = this.send({ t: "model", sessionKey: was.key, model: own ?? { mode: "refuse", reason: BOT_PLAN_ENDED_REFUSAL } });
        // No host: its hello asks again.
        if (sent && !own) this.seatBot(was.key, null);
      } catch (error) {
        console.error(JSON.stringify({ level: "error", event: "computer.bot_seat_failed", message: errorText(error) }));
      }
    }
  }

  // ------------------------------------------------------------------ the organization's API keys (org-model-key.ts)

  /** The organization's serving fallback for `provider` (the first healthy one), unsealed; null when none is. */
  private async orgModelKey(provider: OrgKeyProvider = "anthropic"): Promise<string | null> {
    if (!this.setting("accountId")) return null;
    return (await this.fallbacks.serving(provider))?.value ?? null;
  }

  /** A Codex session's route on the organization's serving OpenAI fallback, an API key or a ChatGPT login (model-key.ts `orgCodexRoute`). */
  private async orgCodexRoute(): Promise<ModelRoute | undefined> {
    if (!this.setting("accountId")) return undefined;
    return orgCodexRoute(this.liveHost()?.profiles, await this.fallbacks.servingCodex());
  }

  /** The single key per provider stored before work 164 (`ORG_KEY_SETTINGS`), for `OrgFallbacks` to migrate. */
  private async legacyOrgKey(provider: OrgKeyProvider): Promise<{ value: string; setAt: string } | undefined> {
    const names = ORG_KEY_SETTINGS[provider];
    const sealed = this.setting(names.sealed);
    const accountId = this.setting("accountId");
    if (!sealed || !accountId) return undefined;
    try {
      return { value: await unseal(sealed, this.env.BLUE_CHANNEL_ENCRYPTION_KEY, names.purpose, orgModelKeyContext(accountId, provider)), setAt: this.setting(names.setAt) ?? new Date().toISOString() };
    } catch {
      console.error(JSON.stringify({ level: "error", event: "computer.org_model_key_undecryptable", accountId, provider }));
      return undefined;
    }
  }

  /** GET /v1/computer/model-key (the installed CLI): per provider, the serving fallback as the single key it knew. Any member may look. */
  async orgModelKeyView(accountId: string): Promise<OrgModelKeysView> {
    this.bind(accountId);
    return { anthropic: await this.fallbacks.firstView("anthropic"), openai: await this.fallbacks.firstView("openai") };
  }

  /** PUT /v1/computer/model-key/{provider}, by an admin (`admin` is the edge's word): replaces the first fallback of its kind. Never logged or echoed. */
  async setOrgModelKey(accountId: string, admin: boolean, raw: unknown, provider: OrgKeyProvider = "anthropic", addedBy?: string): Promise<{ ok: true; key: OrgModelKeysView[OrgKeyProvider] } | OrgModelKeyRefusal> {
    if (!admin) return { ok: false, ...ORG_MODEL_KEY_ERRORS.forbidden };
    this.bind(accountId);
    const result = await this.fallbacks.putKey(provider, raw, addedBy);
    if (!result.ok) return result;
    console.log(JSON.stringify({ level: "info", event: "computer.org_model_key_set", accountId, provider }));
    await this.orgModelKeyChanged(provider);
    return { ok: true, key: await this.fallbacks.firstView(provider) };
  }

  /** DELETE /v1/computer/model-key/{provider} (admins): every fallback of the provider goes; sessions go back to what runs without them. */
  async clearOrgModelKey(accountId: string, admin: boolean, provider: OrgKeyProvider = "anthropic"): Promise<{ ok: true } | OrgModelKeyRefusal> {
    if (!admin) return { ok: false, ...ORG_MODEL_KEY_ERRORS.forbidden };
    this.bind(accountId);
    if (!(await this.fallbacks.clear(provider))) return { ok: true };
    console.log(JSON.stringify({ level: "info", event: "computer.org_model_key_cleared", accountId, provider }));
    await this.orgModelKeyChanged(provider);
    return { ok: true };
  }

  // ------------------------------------------------------------------ the organization's fallbacks (work 164, org-fallbacks.ts)

  /** GET /v1/computer/model-fallbacks: every member sees the lists, last four characters only. */
  async orgFallbacksView(accountId: string): Promise<OrgFallbacksView> {
    this.bind(accountId);
    return this.fallbacks.view();
  }

  /** POST /v1/computer/model-fallbacks/{provider} (admins): appended at the bottom. */
  async addOrgFallback(
    accountId: string,
    admin: boolean,
    provider: OrgKeyProvider,
    input: { kind: OrgFallbackKind; label?: unknown; key?: unknown },
    addedBy?: string,
  ): Promise<{ ok: true; fallback: OrgFallbackView } | OrgFallbackRefusal> {
    if (!admin) return { ok: false, ...ORG_MODEL_KEY_ERRORS.forbidden };
    this.bind(accountId);
    const result = await this.fallbacks.add(provider, input.kind, input.label, input.key, addedBy);
    if (!result.ok) return result;
    console.log(JSON.stringify({ level: "info", event: "computer.org_fallback_added", accountId, provider, kind: input.kind }));
    await this.orgModelKeyChanged(provider);
    return result;
  }

  /** PATCH /v1/computer/model-fallbacks/{id} (admins): a new name. */
  async renameOrgFallback(accountId: string, admin: boolean, id: string, label: unknown): Promise<{ ok: true; fallback: OrgFallbackView } | OrgFallbackRefusal> {
    if (!admin) return { ok: false, ...ORG_MODEL_KEY_ERRORS.forbidden };
    this.bind(accountId);
    return this.fallbacks.rename(id, label);
  }

  /** PUT /v1/computer/model-fallbacks/{provider}/order (admins). */
  async reorderOrgFallbacks(accountId: string, admin: boolean, provider: OrgKeyProvider, ids: unknown): Promise<{ ok: true; fallbacks: OrgFallbackView[] } | OrgFallbackRefusal> {
    if (!admin) return { ok: false, ...ORG_MODEL_KEY_ERRORS.forbidden };
    this.bind(accountId);
    const result = await this.fallbacks.reorder(provider, ids);
    if (result.ok) await this.orgModelKeyChanged(provider);
    return result;
  }

  /** DELETE /v1/computer/model-fallbacks/{id} (admins). */
  async removeOrgFallback(accountId: string, admin: boolean, id: string): Promise<{ ok: true } | OrgFallbackRefusal> {
    if (!admin) return { ok: false, ...ORG_MODEL_KEY_ERRORS.forbidden };
    this.bind(accountId);
    const { provider } = await this.fallbacks.remove(id);
    if (provider) {
      console.log(JSON.stringify({ level: "info", event: "computer.org_fallback_removed", accountId, provider }));
      await this.orgModelKeyChanged(provider);
    }
    return { ok: true };
  }

  /** Asks the provider whether a fallback credential works (verify-fallback.ts); a field so tests answer for it. */
  private verifyFallback: typeof verifyFallback = (provider, kind, value) => verifyFallback(provider, kind, value);

  /** A fallback added by a connect code (the overlay's redeem): logged, and the sessions told, as a POST is. */
  private async fallbackConnected(
    provider: OrgKeyProvider,
    add: () => Promise<{ ok: true; fallback: OrgFallbackView } | OrgFallbackRefusal>,
  ): Promise<{ ok: true; fallback: OrgFallbackView } | OrgFallbackRefusal> {
    const result = await add();
    if (!result.ok) return result;
    console.log(JSON.stringify({ level: "info", event: "computer.org_fallback_added", accountId: this.setting("accountId"), provider, kind: "subscription", via: "code" }));
    await this.orgModelKeyChanged(provider);
    return result;
  }

  /**
   * The proxy saw a fallback rate-limited or rejected: sessions move to the next one, and come back when it
   * recovers. A ChatGPT login's 401 goes to the refresh first; without one (the public build) it is invalid.
   */
  private async fallbackObserved(observed: { key: string; status?: number; headers?: Record<string, string>; body?: string }): Promise<void> {
    if (!this.setting("accountId")) return;
    const seen = await this.fallbacks.observed(observed);
    if (!seen) return;
    if ("refresh" in seen) {
      if (this.access.orgCodex) await this.access.orgCodex.unauthorized(seen.refresh);
      else {
        const change = this.fallbacks.invalidate(seen.refresh);
        if (change) await this.fallbackChanged(change);
      }
      return;
    }
    await this.fallbackChanged(seen.change);
  }

  /** A fallback's health changed: telemetry, the sessions, and the recovery alarm. */
  private async fallbackChanged(change: FallbackChange): Promise<void> {
    void this.telemetry.within(undefined, async (t) => t.emit("model.org_fallback_health", { data: change }));
    await this.orgModelKeyChanged(change.provider);
    await this.purposeScheduler("fallback")(this.fallbacks.nextRecovery());
  }

  /** The "fallback" alarm: a rate-limited fallback's limit passed; one higher in the list serves again. */
  private async fallbackRecovered(): Promise<void> {
    await this.orgModelKeyChanged("anthropic");
    await this.purposeScheduler("fallback")(this.fallbacks.nextRecovery());
  }

  /**
   * The serving fallback may have changed. Anthropic's is the managed route: the host gets it as `models` now,
   * and a session sent the old one explicitly gets the new one at its next turn. OpenAI's is a per-session
   * route only: each Codex turn is routed again, so the next one runs on the new fallback, or is refused without one.
   */
  private async orgModelKeyChanged(provider: OrgKeyProvider): Promise<void> {
    this.unsealed.clear();
    if (provider === "anthropic" && this.socket()) this.send({ t: "credentials", ...(await this.hostCredentials()) });
  }

  /** A session's surface for telemetry, from its row here. */
  private surfaceOf(sessionId: string): ApiSurface | undefined {
    const row = [...this.ctx.storage.sql.exec<{ originType: string | null; channelId: string | null; threadTs: string | null }>(
      "SELECT origin_type AS originType, channel_id AS channelId, thread_ts AS threadTs FROM sessions WHERE session_id = ?",
      sessionId,
    )][0];
    return row && surfaceOfSession(row);
  }

  /** `model.route_resolved`: which credential a session's turn runs on. Names the kind only, never a key or a fingerprint. */
  private routeResolved(session: CalvinSessionSpec, routed: { model?: ModelRoute; refused?: true; reason?: RouteReason; error?: unknown }): void {
    if (routed.error && !routed.refused) return;
    const route = routed.refused ? { mode: "refuse" } : (routed.model ?? { mode: "managed" });
    const sessionId = session.sessionId;
    const surface = surfaceOfSpec(session);
    void this.telemetry.within(undefined, async (t) => {
      const orgServing = this.setting("accountId") ? await this.fallbacks.serving("anthropic") : undefined;
      let credential = routeCredential(route, routed.reason, orgServing?.kind);
      // The managed route of a free organization without its own Anthropic key is the plan refusal: nothing is spent.
      if (credential === "platform_fallback" && (await this.freePlanKnown().catch(() => false))) credential = "none";
      const profile = (route as { profile?: string }).profile;
      const codexKey = profile === OPENAI_KEY_PROFILE || profile === CHATGPT_PROFILE;
      const position = credential === "org_api_key" || credential === "org_subscription" ? (codexKey ? (await this.fallbacks.serving("openai"))?.position : orgServing?.position) : undefined;
      t.emit("model.route_resolved", {
        ...(sessionId ? { session_key: sessionId } : {}),
        surface,
        data: { credential, ...(routed.reason ? { reason: routed.reason } : {}), ...(position ? { fallback_position: position } : {}) },
      });
    });
  }

  /**
   * `unseal`, remembered in this object's memory (work 068 §3d): the bot
   * token and the model key were decrypted on every flush and every Slack
   * call. Keyed by the ciphertext itself, so a relinked token or a refreshed
   * key is a new entry; the memo is also cleared when either changes
   * (`modelKeyChanged`, `linkSlack`, `unlinkSlack`). Failures are not kept.
   */
  private async unsealCached(sealed: string, purpose: SealPurpose, context: string): Promise<string> {
    const memo = `${purpose}\0${context}\0${sealed}`;
    const known = this.unsealed.get(memo);
    if (known !== undefined) return known;
    const value = await unseal(sealed, this.env.BLUE_CHANNEL_ENCRYPTION_KEY, purpose, context);
    if (this.unsealed.size >= 16) this.unsealed.clear();
    this.unsealed.set(memo, value);
    return value;
  }

  /** The Slack actor's credentials for the host; none when it cannot be asked (the host keeps what it had until the next `credentials`). */
  private async slackForHost(): Promise<Awaited<ReturnType<SlackRpc["forHost"]>>["slack"]> {
    try {
      return (await this.slackToken.read()).slack;
    } catch (error) {
      console.warn(JSON.stringify({ level: "warn", event: "computer.slack_read_failed", message: errorText(error) }));
      return null;
    }
  }

  /**
   * The organization's managed model key (model-key.ts). The account owns it;
   * this object keeps a sealed copy (or the fact that there is none) in its own
   * storage, so no message waits on the account (work 058). An old copy is
   * re-read in the background, and the edge's bind and delete routes push
   * changes (`modelKeyChanged`). Only an organization's first lookup is remote.
   * None yet: provisioning is asked for in the background, and the host is sent
   * fresh credentials when it lands.
   */
  private async organizationModelKey(): Promise<{ key: string | null; source: "local" | "remote" | "none" }> {
    const accountId = this.setting("accountId");
    if (!accountId || isPoolId(accountId)) return { key: null, source: "none" };
    const storedAt = Number(this.setting("modelKeyStoredAt") ?? 0);
    if (!storedAt) return { key: await this.refreshModelKey(accountId), source: "remote" };
    const sealed = this.setting("modelKeySealed");
    let key: string | null = null;
    if (sealed) {
      try {
        key = await this.unsealCached(sealed, "managed-model-key", modelKeyContext(accountId));
      } catch {
        console.error(JSON.stringify({ level: "error", event: "computer.model_key_undecryptable", accountId }));
        return { key: await this.refreshModelKey(accountId), source: "remote" };
      }
    }
    if (Date.now() - storedAt > (key ? MODEL_KEY_RECHECK_MS : MODEL_KEY_MISS_TTL_MS)) this.ctx.waitUntil(this.refreshModelKey(accountId));
    if (!key) this.provisionModelKey(accountId);
    return { key, source: "local" };
  }

  /** Re-read the key from the account and store its sealed copy, or its absence. One at a time; never throws. */
  private refreshModelKey(accountId: string): Promise<string | null> {
    this.refreshingModelKey ??= (async () => {
      const started = Date.now();
      let key: string | null;
      try {
        key = (await this.account().resolveManagedModelCredential(MANAGED_MODEL_PROVIDER))?.key ?? null;
      } catch (error) {
        console.error(JSON.stringify({ level: "error", event: "computer.model_key_unavailable", accountId, message: errorText(error) }));
        return null;
      }
      console.log(JSON.stringify({ level: "info", event: "computer.model_key_fetched", accountId, ms: Date.now() - started, found: !!key }));
      if (key) this.put("modelKeySealed", await seal(key, this.env.BLUE_CHANNEL_ENCRYPTION_KEY, "managed-model-key", modelKeyContext(accountId)));
      else this.remove("modelKeySealed");
      this.put("modelKeyStoredAt", String(Date.now()));
      if (!key) this.provisionModelKey(accountId);
      return key;
    })().finally(() => {
      this.refreshingModelKey = undefined;
    });
    return this.refreshingModelKey;
  }

  /** The edge bound or deleted this organization's model key (work 058): refresh the copy and push it to the host. */
  async modelKeyChanged(): Promise<void> {
    const accountId = this.setting("accountId");
    if (!accountId || isPoolId(accountId)) return;
    this.unsealed.clear();
    await this.refreshModelKey(accountId);
    this.send({ t: "credentials", ...(await this.hostCredentials()) });
  }

  private provisionModelKey(accountId: string): void {
    if (this.provisioningModelKey) return;
    if (Date.now() - Number(this.setting("modelKeyRequestedAt") ?? 0) < MODEL_KEY_PROVISION_INTERVAL_MS) return;
    this.put("modelKeyRequestedAt", String(Date.now()));
    this.provisioningModelKey = (async () => {
      if ((await requestManagedModelKey(this.env, accountId)) !== "requested") return;
      if (!(await this.refreshModelKey(accountId))) {
        console.warn(JSON.stringify({ level: "warn", event: "computer.model_key_not_bound", accountId }));
        return;
      }
      console.log(JSON.stringify({ level: "info", event: "computer.model_key_provisioned", accountId }));
      this.send({ t: "credentials", ...(await this.hostCredentials()) });
    })()
      .catch((error: unknown) => console.error(JSON.stringify({ level: "error", event: "computer.model_key_provision_failed", accountId, message: errorText(error) })))
      .finally(() => {
        this.provisioningModelKey = undefined;
      });
    this.ctx.waitUntil(this.provisioningModelKey);
  }

  /** Slack's Web API, through the Slack actor (it holds the token); a call that did not reach it is Slack's failure. */
  private async slack(method: string, body: Record<string, unknown>): Promise<SlackResult> {
    try {
      return await this.actors.slack().api(method, body);
    } catch (error) {
      return { ok: false, error: errorText(error) };
    }
  }

  /** One person, by the table's key: this is read for every spec sent, and for every row a first wake pins. */
  private person(slackUserId: string): CalvinPerson {
    return this.people("WHERE slack_user_id = ?", slackUserId)[0] ?? personFor(slackUserId);
  }

  private people(where = "", ...values: string[]): CalvinPerson[] {
    return [...this.ctx.storage.sql.exec<{ slackUserId: string; dir: string; gitName: string; gitEmail: string }>(
      `SELECT slack_user_id AS slackUserId, dir, git_name AS gitName, git_email AS gitEmail FROM people ${where} ORDER BY slack_user_id`,
      ...values,
    )].map((row) => ({ ...row }));
  }

  private sessionIdOf(key: string): string | undefined {
    return [...this.ctx.storage.sql.exec<{ id: string }>("SELECT session_id AS id FROM sessions WHERE runner_key = ?", key)][0]?.id;
  }

  /** The published bot a runner key's session runs as, from its row, as a session's subject never changes. Null: a person's. Undefined: no such session, which is nobody's. */
  private botOf(key: string): string | null | undefined {
    return [...this.ctx.storage.sql.exec<{ bot: string | null }>("SELECT bot FROM sessions WHERE runner_key = ?", key)][0]?.bot;
  }

  /** The published bot a session runs as, by the session's id. */
  private botRunning(sessionId: string): string | undefined {
    return [...this.ctx.storage.sql.exec<{ bot: string | null }>("SELECT bot FROM sessions WHERE session_id = ?", sessionId)][0]?.bot ?? undefined;
  }

  /**
   * Whom the session a host names acts as now (auth/subject.ts). A bot's is asked of Org at each use, as the bot may
   * have been closed; a person's is a person's for good, so nothing of theirs waits for Org. No session here: no one.
   */
  private async runnerSubject(key: string): Promise<Subject> {
    const row = [...this.ctx.storage.sql.exec<{ id: string | null; bot: string | null }>("SELECT session_id AS id, bot FROM sessions WHERE runner_key = ?", key)][0];
    if (!row?.id) return { kind: "none" };
    return row.bot === null ? { kind: "owner" } : this.actors.org().subjectOf(row.id);
  }

  /** Refuses what a host asks for a published bot's session and only a person's may have. */
  private personsOnly(key: string, what: string): void {
    const bot = this.botOf(key);
    if (bot === undefined) throw new Error("This computer does not know that session.");
    if (bot !== null) throw new Error(`${what} is not available to a published bot.`);
  }

  private session(key: string): SessionRow | undefined {
    return [...this.ctx.storage.sql.exec<SessionRow>(`${SESSION_SELECT} WHERE runner_key = ?`, key)][0];
  }

  /**
   * The model provider refused a turn for credits (Calvin's `out-of-credits`).
   * OpenRouter refuses a call its key's remaining limit can't cover, so this
   * can come while billing still shows credits left and admits messages: the
   * thread is owed the paywall, as a refused message is.
   */
  private async outOfCredits(key: string): Promise<void> {
    const sessionId = this.sessionIdOf(key);
    if (!sessionId || !this.runnerSession(key)) return;
    console.log(JSON.stringify({ level: "info", event: "computer.turn_refused_credits", accountId: this.accountId() }));
    this.owePaywall(sessionId, await refusal(this.env, this.accountId()));
  }

  /**
   * Whether this Slack user may write to the session behind a runner key: Org's
   * access record decides (spec 35.2), read as their principal (the Slack actor's).
   * A session Org has no record of is as before for one without an owner: allowed.
   * `strict` (granting a connection): such a session is its owner's alone.
   */
  private async instructs(key: string, userId: string, strict = false): Promise<boolean> {
    if (strict && this.session(key)?.ownerId === userId) return true;
    const sessionId = this.sessionIdOf(key);
    if (!sessionId) return !strict;
    const access = await this.actors.org().access(sessionId);
    if (!access) return !strict;
    const p = await this.actors.slack().principal(userId);
    if (access.writers === "members") return !!p && (p.kind === "member" || p.kind === "key");
    return !!p && access.writers.includes(byOf(p));
  }

  /**
   * A session waiting for a secret or a connection goes on: one turn in its
   * log, as the person who gave it (its SessionLog owes the drain). Idempotent on `ts`.
   */
  private async wakeSession(session: { key: string }, userId: string, text: string, ts: string): Promise<void> {
    const sessionId = this.sessionIdOf(session.key);
    if (!sessionId) return;
    const p = await this.actors.slack().principal(userId);
    if (!p) return;
    await this.actors.log(sessionId).accept(p, {
      id: await turnIdFor(session.key, `${ts}\0wake`),
      kind: "turn",
      body: { input: text, slack: { userId, ts, files: [], mentioned: true, context: [], linked: [] } },
      surfaceId: await surfaceIdFor(sessionId, "slack", session.key),
    });
  }

  /** A runner key of this organization's workspace → its conversation. */
  private runnerSession(key: string): { key: string; ownerId: string; channelId: string; threadTs: string } | undefined {
    const parsed = parseSessionKey(key);
    if (!parsed || parsed.teamId !== this.setting("slackTeamId")) return undefined;
    const row = this.session(key);
    return row?.ownerId ? { key, ownerId: row.ownerId, channelId: row.channelId, threadTs: row.threadTs } : undefined;
  }

  /**
   * The Slack user a member is, for the owner of a Slack thread they start: model access's link, else the
   * Slack actor's, which is the one that named them by their member id.
   */
  private async slackOfMember(member: string): Promise<string | undefined> {
    const linked = linkedSlackUser(this.access, member, this.userOf);
    if (linked) return linked;
    try {
      return await this.actors.slack().slackUserOf(member);
    } catch (error) {
      console.warn(JSON.stringify({ level: "warn", event: "computer.slack_of_member_failed", message: errorText(error) }));
      return undefined;
    }
  }

  /**
   * A runner key's conversation for secrets: as `runnerSession`, and also a session with no Slack owner (started
   * off Slack by a member who linked no Slack user), so its request_secret can still post the button in its thread.
   */
  private secretSession(key: string): { key: string; ownerId?: string; channelId: string; threadTs: string } | undefined {
    const parsed = parseSessionKey(key);
    if (!parsed || parsed.teamId !== this.setting("slackTeamId")) return undefined;
    const row = this.session(key);
    if (!row) return undefined;
    return { key, ...(row.ownerId ? { ownerId: row.ownerId } : {}), channelId: row.channelId, threadTs: row.threadTs };
  }

  /**
   * The `cs_…` id of the session a host names (by its runner's key) for an OpenComputer key: the key's
   * `session_key`, which the edge makes an agent principal of that session. Undefined: no session here,
   * and no key is minted.
   */
  private keySession(key: unknown): string | undefined {
    if (typeof key !== "string") return undefined;
    return [...this.ctx.storage.sql.exec<{ id: string }>("SELECT session_id AS id FROM sessions WHERE runner_key = ?", key)][0]?.id;
  }

  private liveSessionKey(key: unknown): string | undefined {
    if (typeof key !== "string" || !this.runnerSession(key)) return undefined;
    const status = this.session(key)?.status;
    return status === "starting" || status === "idle" || status === "busy" ? key : undefined;
  }

  /**
   * Whose user-scope secrets a session gets: a Slack session's owner; an API session's dashboard owner only through
   * the Slack user they linked (work 083). Undefined: the session's and the workspace's secrets only.
   */
  private secretsOwner(row: { ownerId: string | null; ownerUserId: string | null }): string | undefined {
    return row.ownerId ?? linkedSlackUser(this.access, row.ownerUserId ?? undefined, this.userOf);
  }

  /** For a scheduled run's thread: the runner key of the thread its schedule is on, whether or not that one is live. */
  private scheduleKey(key: string): string | undefined {
    return [...this.ctx.storage.sql.exec<{ key: string }>(
      "SELECT t.runner_key AS key FROM sessions r JOIN sessions t ON t.session_id = r.scheduled_by WHERE r.runner_key = ?",
      key,
    )][0]?.key;
  }

  /**
   * The other names a thread's grants may be stored under (design 029 4.2), in the one read that found its schedule's
   * thread before: its own `cs_` id, and that thread's runner key and id. An id that is also another row's runner key
   * is left out: a grant stored under it is that row's, and grants are still written by key.
   */
  private grantNames(key: string): Pick<ComputerGrantAudience, "sessionId" | "scheduleKey" | "scheduleId"> {
    const own = (row: string) => `CASE WHEN EXISTS (SELECT 1 FROM sessions k WHERE k.runner_key = ${row}.session_id AND k.runner_key <> ${row}.runner_key) THEN NULL ELSE ${row}.session_id END`;
    const row = [...this.ctx.storage.sql.exec<{ sessionId: string | null; scheduleKey: string | null; scheduleId: string | null }>(
      `SELECT ${own("r")} AS sessionId, t.runner_key AS scheduleKey, ${own("t")} AS scheduleId
         FROM sessions r LEFT JOIN sessions t ON t.session_id = r.scheduled_by WHERE r.runner_key = ?`,
      key,
    )][0];
    return {
      ...(row?.sessionId ? { sessionId: row.sessionId } : {}),
      ...(row?.scheduleKey ? { scheduleKey: row.scheduleKey } : {}),
      ...(row?.scheduleId ? { scheduleId: row.scheduleId } : {}),
    };
  }

  /** The sessions a change of the secrets is sent to: those that run, and those sent a start that may still be on its way up. */
  private static readonly TAKES_SECRETS = "(status IN ('starting', 'idle', 'busy') OR start_sent_at > ?)";

  /** Secrets changed: send each affected session its new set. */
  private async pushSecrets(which: { key?: string; owner?: string }): Promise<void> {
    const live = [...this.ctx.storage.sql.exec<{ key: string; ownerId: string | null; ownerUserId: string | null }>(
      `SELECT runner_key AS key, owner_id AS ownerId, owner_user_id AS ownerUserId FROM sessions WHERE ${ComputerDurableObject.TAKES_SECRETS} AND bot IS NULL`, Date.now() - START_LASTS_MS,
    )];
    for (const session of live) {
      if (!session.ownerId && !session.ownerUserId) continue;
      const owner = this.secretsOwner(session);
      const schedule = this.scheduleKey(session.key);
      if ((which.key && session.key !== which.key && schedule !== which.key) || (which.owner && owner !== which.owner)) continue;
      await inOrder(() => this.secrets.forSession(session.key, owner, schedule), () => this.secrets.rev(), (set) => this.send({ t: "secrets", sessionKey: session.key, ...set }));
    }
  }

  /** A published bot's secrets changed: send its sessions its new set. One sent nothing gets it with its next delivery. */
  private async pushBotSecrets(bot: string): Promise<void> {
    const live = [...this.ctx.storage.sql.exec<{ key: string }>(`SELECT runner_key AS key FROM sessions WHERE ${ComputerDurableObject.TAKES_SECRETS} AND bot = ?`, Date.now() - START_LASTS_MS, bot)];
    if (live.length === 0) return;
    await inOrder(() => this.secrets.forBot(bot), () => this.secrets.rev(), (set) => {
      for (const { key } of live) this.send({ t: "secrets", sessionKey: key, ...set });
    });
  }

  // ------------------------------------------------------------------ GitHub

  private account(): AccountStub {
    return this.env.ACCOUNTS.getByName(this.accountId()) as unknown as AccountStub;
  }

  /**
   * The workspace definition for `welcome`: fresh if GitHub answers in time,
   * else the last one, else none (no change). `definition.refreshed` times
   * the account object's part (installations, token mints) apart from
   * GitHub's (the repository listing).
   */
  private async definition(): Promise<WorkspaceDefinition | null> {
    return this.telemetry.within(undefined, async (t) => {
      const span = t.start("definition.refreshed");
      const timing: DefinitionTiming = { accountMs: 0, githubMs: 0 };
      const data = () => ({ account_ms: timing.accountMs, github_ms: timing.githubMs });
      try {
        const fresh = await Promise.race([
          this.reach.refresh(undefined, timing),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), DEFINITION_TIMEOUT_MS)),
        ]);
        if (fresh) {
          const definition = workspaceDefinition("organization", fresh, this.knowledge(), await this.memoryRemote());
          const changed = JSON.stringify(definition) !== this.setting("definition");
          this.put("definition", JSON.stringify(definition));
          span.end({ outcome: "completed", data: { ...data(), repos: fresh.length, changed, timed_out: false } });
          return definition;
        }
        span.end({ outcome: "timed_out", error_type: "timeout", data: { ...data(), timed_out: true } });
      } catch (error) {
        span.end({ outcome: "failed", error_type: "unknown", data: data() });
        console.warn(JSON.stringify({ level: "warn", event: "computer.definition_refresh_failed", message: errorText(error) }));
      }
      const cached = this.setting("definition");
      return cached ? (JSON.parse(cached) as WorkspaceDefinition) : null;
    });
  }

  /** The organization's knowledge repository (`owner/name`), as Org last answered `forHost` (`readOrg`), or none. */
  private knowledge(): string | undefined {
    return this.setting("knowledge") || undefined;
  }

  /**
   * The clone URL (no credentials) of the organization's memory repository
   * (work 170), creating it on first ask; none when this gateway has no
   * Code.Storage or it fails (the next definition tries again).
   */
  private async memoryRemote(): Promise<string | undefined> {
    const cached = this.setting("memory_remote");
    if (cached) return cached;
    if (!this.env.SERVERLESS_AGENTS_DB) return undefined;
    const env = { ...this.env, SERVERLESS_AGENTS_DB: this.env.SERVERLESS_AGENTS_DB } as AutomationRepositoryEnv;
    if (!codeStorageConfigurationFromEnv(env)) return undefined;
    try {
      const { remoteUrl } = await memoryRepositoryCredential(env, { accountId: this.accountId(), userId: "computer" });
      this.put("memory_remote", remoteUrl);
      return remoteUrl;
    } catch (error) {
      console.warn(JSON.stringify({ level: "warn", event: "computer.memory_repository_failed", message: errorText(error) }));
      return undefined;
    }
  }

  /**
   * The answer to a host's `token`. A session it names is held to its subject: a published bot's gets a GitHub token on
   * the bot's repositories and a key of its own, and pushes nothing. An ask for a bot's folder may name the bot instead,
   * and gets the first of these. One that names neither is the host's own, for a helper: `besideBots`, on a host that
   * runs published bots, it writes to no repository and gets no key, so one that should have named a bot cannot.
   */
  private async tokenFor(event: Extract<CalvinHostToGateway, { t: "token" }>, besideBots: boolean): Promise<CalvinGitHubToken> {
    const sessionId = this.keySession(event.sessionKey);
    const kind = event.kind ?? "github";
    const subject = await this.tokenSubject(event);
    if (subject.kind === "none") throw new Error("This session has ended, or its bot is not running.");
    if (event.sessionKey === undefined && kind !== "github" && (subject.kind === "bot" || (besideBots && (kind === "opencomputer" || kind === "automation-repo")))) {
      throw new Error("This request names no session.");
    }
    if (subject.kind === "bot" && kind !== "github" && kind !== "opencomputer") throw new Error("A published bot has no access to this repository.");
    switch (kind) {
      case "opencomputer":
        return mintOpenComputerKey(this.env, this.accountId(), sessionId, subject.kind === "owner");
      case "automation-repo":
      case "memory-repo":
        return this.repositoryPushCredential(kind);
      case "thread-mirror":
        return this.threadMirrorPushCredential(event.repos);
      case "thread-history":
        return this.threadHistoryCredential(event.history);
      default:
        return subject.kind === "bot" ? this.mintBotToken(subject.bot, event.repos, sessionId) : this.mintToken(event.repos, sessionId, event.sessionKey === undefined && besideBots ? READ_GITHUB_PERMISSIONS : AGENT_GITHUB_PERMISSIONS);
    }
  }

  /**
   * Whom a `token` is for. A bot it names is one that runs now, and the one its session runs as if it names that too.
   * No one for a bot's session that has ended; a person's stays theirs.
   */
  private async tokenSubject({ sessionKey, bot }: Extract<CalvinHostToGateway, { t: "token" }>): Promise<Subject> {
    if (bot === undefined && sessionKey === undefined) return { kind: "owner" };
    const subject = await (sessionKey === undefined ? this.actors.org().subjectOf(bot!) : this.runnerSubject(sessionKey));
    if (sessionKey !== undefined && subject.kind === "bot" && this.api.ended(sessionKey)) return { kind: "none" };
    if (bot === undefined) return subject;
    return subject.kind === "bot" && subject.bot === bot ? subject : { kind: "none" };
  }

  /**
   * A published bot's GitHub token, on those of its repositories that were asked for (`selectBotTokenTarget`): the one it has, or one minted.
   * A list that has gone stale (a repository renamed, or no longer granted, which fails the whole mint) is read again once.
   */
  private async mintBotToken(bot: string, repos: string[] | undefined, sessionId: string | undefined): Promise<{ token: string; expiresAt: string }> {
    const installations = await this.reach.installations(bot);
    let refused = "";
    for (const list of [() => this.reach.listed(bot), () => this.reach.relist("token", bot)]) {
      const listed = await list();
      if (!listed) break;
      const target = selectBotTokenTarget(repos, this.botRepos.of(bot), installations, listed);
      if (!target.ok) {
        refused = target.error;
        continue;
      }
      const wanted = { bot, asker: sessionId ?? "", installationId: target.installationId, rights: target.rights, repositoryIds: target.repositoryIds };
      const kept = await this.botTokens.kept(wanted);
      if (kept) return BotTokens.forHost(kept);
      const minted = await this.account().mintGitHubInstallationToken({
        bot,
        installationId: target.installationId,
        permissionsUpTo: botPermissions(target.rights),
        repositoryIds: target.repositoryIds,
      });
      if (minted.outcome === "minted") {
        if (await this.botTokens.keep(wanted, minted)) {
          // Kept first, then asked: a bot that ended meanwhile, or acts through another installation, either finds this
          // one to take back, or is seen here.
          const [subject, now] = await Promise.all([this.actors.org().subjectOf(bot), this.reach.installations(bot)]);
          if (subject.kind === "bot" && now.some(({ id }) => id === target.installationId)) return BotTokens.forHost(this.minted(minted, sessionId).token);
          await this.botTokens.takeBack(bot, undefined);
        }
        throw new Error("What this bot can use has just changed. Try again.");
      }
      refused = mintRefusal(minted);
    }
    throw new Error(refused);
  }

  /** A minted token as the host takes it; what it reaches is recorded. */
  private minted({ token, expiresAt, repositories }: Extract<GitHubTokenMint, { outcome: "minted" }>, sessionId: string | undefined): { token: string; expiresAt: string } {
    if (sessionId && repositories) this.ctx.waitUntil(this.recordRepositoryUse(sessionId, "mint", () => repositories));
    return { token, expiresAt };
  }

  async botRepositories(bot: string): Promise<BotRepository[]> {
    const now = new Map(this.reach.listed(bot).map((repository) => [repository.id, repository.fullName]));
    return this.botRepos.of(bot).map(({ id, fullName }) => ({ id, fullName: now.get(id) ?? fullName })).sort((a, b) => a.fullName.localeCompare(b.fullName));
  }

  async repositoryForBot(bot: string, fullName: string, rights: RepositoryRights): ReturnType<ComputerRpc["repositoryForBot"]> {
    const installations = await this.reach.installations(bot);
    for (const list of [() => this.reach.listed(bot), () => this.reach.relist("token", bot)]) {
      const target = selectBotTokenTarget([fullName], this.botRepos.of(bot), installations, (await list()) ?? []);
      if (target.ok) return rights === "write" && target.rights !== "write" ? null : { bot, installationId: target.installationId, repositoryId: target.repositoryIds[0]! };
    }
    return null;
  }

  async putBotRepository(bot: string, id: number, rights: RepositoryRights = "read"): ReturnType<ComputerRpc["putBotRepository"]> {
    const has = this.botRepos.of(bot).find((row) => row.id === id);
    // Nothing is added to what it may do, so nothing is asked of GitHub: a repository out of reach now may come back.
    if (has && rights === "read") {
      this.botRepos.put(bot, has, rights);
      const ended = await this.botTokens.takeBack(bot, id, "writes");
      return { id, fullName: has.fullName, ...(ended ? {} : { tokenOut: true as const }) };
    }
    const listed = (await this.reach.refresh(bot)).find((repository) => repository.id === id);
    if (!listed) return null;
    const row = { id, fullName: listed.fullName };
    this.botRepos.put(bot, row, rights);
    return row;
  }

  async removeBotRepository(bot: string, id?: number): ReturnType<ComputerRpc["removeBotRepository"]> {
    this.botRepos.remove(bot, id);
    return (await this.botTokens.takeBack(bot, id)) ? {} : { tokenOut: true };
  }

  async endBot(bot: string): Promise<void> {
    const ended = this.botTokens.takeBack(bot, undefined);
    if (this.secrets.removeAllOfBot(bot)) await this.pushBotSecrets(bot);
    await ended;
  }

  async gitHubIdentityChanged(bot: string, { revoke }: { revoke: boolean }): Promise<TokenOut> {
    // Which act for it now is not known when the Account object does not answer: then all are taken back.
    const ended = revoke ? this.reach.installations(bot).then((now) => this.botTokens.takeBackOthers(bot, now.map(({ id }) => id)), () => this.botTokens.takeBack(bot, undefined)) : true;
    this.reach.forget(bot);
    // The list is read again at the bot's next token too, so GitHub not answering now holds up nothing.
    await this.reach.refresh(bot).catch((error) => console.warn(JSON.stringify({ level: "warn", event: "bot_github.relist_failed", bot, name: error instanceof Error ? error.name : typeof error })));
    return (await ended) ? {} : { tokenOut: true };
  }

  /**
   * A host's `token`: from the installation that owns the requested
   * repositories, narrowed to them and to what an agent may do
   * (`AGENT_GITHUB_PERMISSIONS`, never the App's runner administration).
   * `sessionId`: whom the host asks for, when it is a session.
   */
  private async mintToken(repos: string[] | undefined, sessionId: string | undefined, permissions: typeof AGENT_GITHUB_PERMISSIONS): Promise<{ token: string; expiresAt: string }> {
    const installations = await this.reach.installations();
    let target = selectTokenTarget(repos, installations, this.reach.listed());
    if (!target.ok && installations.length && repos?.some((repo) => !repo.includes("/"))) {
      target = selectTokenTarget(repos, installations, await this.reach.refresh());
    }
    if (!target.ok) throw new Error(target.error);
    const minted = await this.account().mintGitHubInstallationToken({
      installationId: target.installationId,
      permissionsUpTo: { ...permissions },
      ...(target.repositories ? { repositories: target.repositories } : {}),
    });
    if (minted.outcome === "minted") return this.minted(minted, sessionId);
    throw new Error(mintRefusal(minted));
  }

  /**
   * For the bot a session is beneath (design 031 3.4): what it did with repositories. It never rejects. The host keeps
   * a token for most of its hour (computer/src/host/tokens.ts), so a mint is not a call per push. The `gh` shim names
   * no repository, so what it reaches is not known here.
   */
  private async recordRepositoryUse(sessionId: string, operation: "checkout" | "mint", repositories: () => MintedRepository[] | Promise<MintedRepository[]>): Promise<void> {
    try {
      const used = await repositories();
      if (used.length) await this.actors.org().recordUses(sessionId, used.map((r) => ({ kind: "repository", id: String(r.id), operation, label: r.fullName })));
    } catch (error) {
      console.warn(JSON.stringify({ level: "warn", event: "bot.use_record_failed", kind: "repository", operation, message: errorText(error) }));
    }
  }
}

function mintRefusal(minted: Exclude<GitHubTokenMint, { outcome: "minted" }>): string {
  if (minted.outcome === "not_connected") return "the GitHub installation is no longer connected";
  if (minted.outcome === "app_not_configured") return "the GitHub App is not configured";
  return `GitHub token request failed: ${minted.message}`;
}

/**
 * Whether a message gets Slack's working status (👀 where unavailable): it is
 * addressed to the app (a mention, a DM, or a reply in one of its threads),
 * it is not a `!` command (`!!` is text), and it is not a reply that
 * @mentions other people and not the app: that one is most likely for them.
 */
export function wantsAcknowledgement(job: Pick<SlackMessageJob, "mentioned" | "channelType" | "text" | "mentionsOthers">, inSession: boolean): boolean {
  const mentioned = job.mentioned || job.channelType === "im";
  if (!inSession && !mentioned) return false;
  const text = commandText(job.text);
  const command = text.startsWith("!") && !text.startsWith("!!");
  return !command && !(!mentioned && job.mentionsOthers);
}

/**
 * The text a `!` command is parsed from: `job.text` without one wrapping pair
 * of backticks (or a code fence), because Slack keeps the code formatting of
 * a command copied from a web page and sends it as `` `!link oc_…` ``.
 */
export function commandText(text: string): string {
  const trimmed = text.trim();
  const code = /^```\s*([\s\S]*?)\s*```$/.exec(trimmed) ?? /^`([^`]+)`$/.exec(trimmed);
  return code?.[1]?.trim() ?? trimmed;
}

function publicStatus(status: string | null): ComputerSession["status"] {
  if (status === "busy" || status === "idle" || status === "error" || status === "starting") return status;
  if (status === "stopped") return "ended";
  return "starting";
}

/** The paywall was posted (086 funnel): `reason` the halt's, or the credit rule's. */
function paywallShown(t: GatewayTelemetry, haltReason: string | null): void {
  t.emit("billing.paywall_shown", { data: { reason: haltReason ?? "credits_exhausted", surface: "slack" } });
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

type OrgModelKeyRefusal = { ok: false; status: number; code: string; message: string };

/** Where each of the organization's API keys was kept before work 164 (org-fallbacks.ts migrates them), and the seal purpose that kept it. */
const ORG_KEY_SETTINGS = {
  anthropic: { sealed: "orgModelKeySealed", last4: "orgModelKeyLast4", setAt: "orgModelKeySetAt", purpose: "org-model-key" },
  openai: { sealed: "orgOpenaiKeySealed", last4: "orgOpenaiKeyLast4", setAt: "orgOpenaiKeySetAt", purpose: "org-openai-key" },
} as const satisfies Record<OrgKeyProvider, { sealed: string; last4: string; setAt: string; purpose: SealPurpose }>;

/** The AAD of an organization's sealed API key for `provider`. */
function orgModelKeyContext(accountId: string, provider: OrgKeyProvider): string {
  return `${accountId}\0org-${provider}-api-key`;
}

/** The AAD of an organization's sealed model key. */
function modelKeyContext(accountId: string): string {
  return `${accountId}\0${MANAGED_MODEL_PROVIDER}`;
}
