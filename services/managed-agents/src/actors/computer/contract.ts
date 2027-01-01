// Computer's contract (spec 36.3): the RPC methods the other actors call on a machine's Computer, and
// their values. Implemented in durable-object.ts. Types only; nothing here runs.

import type { BotConnection, ConnectorToAsk, GiveConnection, GiveRefusal, NotGivable } from "../../edge/bot-grants.js";
import type { ComputerGrantScope, GitHubInstallation, GitHubTokenMint, OwnComputerConnection } from "../../protocol.js";
import type { GrantableConnection } from "./held-for-org/connections.js";
import type { SessionSettings, SessionSurface } from "../../api-objects/objects.js";
import type { Access, Principal } from "../../auth/principal.js";
import type { RoleSpec, SessionRow } from "../org/contract.js";
import type { SlackThread } from "../thread-writer/contract.js";
import type { AssertedApiKey } from "../../edge/auth.js";
import type { OrgFallbackKind, OrgKeyProvider } from "./held-for-org/model-access/org-model-key.js";
import type { CalvinCiSize, CalvinCiStatus } from "../../host-protocol/frames.js";

/** What a secret can be, for a route to say why before anything is sent. */
export { MAX_VALUE as SECRET_MAX_BYTES, botSecretNameProblem } from "./held-for-org/secrets/secrets.js";

/** The organization's model fallbacks (work 164), as the dashboard routes name them. */
export type { OrgFallbackKind, OrgKeyProvider };

// ------------------------------------------------------------------ Computer (36.3)

export type StartSpec = {
  session: SessionRow;
  settings: SessionSettings;
  role: RoleSpec | null;
  /** For a scheduled run's thread: the thread its schedule is on, whose connections and secrets it also gets (design 027 5.6). */
  scheduledBy?: string;
  /** The published bot the session runs as, itself or a thread beneath it, by the name it has now; null: a person's. Never left out: a start that does not say is refused. */
  bot: { id: string; name: string | null } | null;
  /** A published bot's conversation in Slack: the surface it is shown on and its place, for the thread's writer. No runner is told of it. */
  place?: { id: string; thread: SlackThread };
  harness?: string;
  trace?: string;
  /** Write its row and start nothing: its runner comes up with the first entry that arrives (design 028 3.4, a bot's conversation). */
  idle?: true;
};
/**
 * What the Slack actor carries over from Computer at cutover (spec 43.1): the install's settings (the bot token
 * sealed, as stored), the people the machine knows and their links to members. Nothing of a thread or a session.
 */
export interface SlackCarry {
  settings: Record<string, string>;
  people: { slack_user_id: string; dir: string; git_name: string; git_email: string; updated_at: number }[];
  links: { slackUser: string; member: string }[];
}

export interface AccessCarry {
  accessDefault: "open" | "owner" | null;
  apiAccessDefault: "owner" | "org" | null;
}

/** A repository a published bot may read, or also write to (design 031 3.2), by GitHub's id; `fullName` as last seen. */
export interface BotRepository {
  id: number;
  fullName: string;
}

/** What a published bot may do with a repository. `write` is also to read. */
export type RepositoryRights = "read" | "write";
/** By id, and never by its name, which may be another repository's by the time GitHub is asked. */
export type GivenRepository = { bot: string; installationId: string; repositoryId: number };

/** One thing a published bot can use (design 031 3.1), as the store that holds it says it. */
export interface BotGrant {
  kind: "connection" | "repository" | "secret";
  /** The connection's id, the repository's id at GitHub, or the secret's name. */
  id: string;
  /** "Linear", "acme/api": all that whoever talks to the bot is told of it. */
  name: string;
  /** "Linear as Dana", "acme/api", for its owner. */
  label: string;
  rights: "use" | RepositoryRights;
  /** A connector's: the tools the bot may call, each as it was approved. */
  tools?: { name: string; digest: string }[];
  /** A secret's: its value is in a file, whose path the variable holds. */
  file?: true;
  /** False while the connection is disconnected, or the repository is not one the organization's GitHub App reaches. */
  available: boolean;
  addedAt: string;
}
export interface PutBotGrant {
  bot: string;
  /** The member whose bot it is: a connection is given only from their own. */
  owner: string;
  kind: BotGrant["kind"];
  id: string;
  tools?: { name: string; digest: string }[];
  /** A repository's; absent: `read`. */
  rights?: RepositoryRights;
  /** A secret's, and nothing else has one: it is kept sealed, and no answer has it. */
  secret?: { value: string; file: boolean };
  /** Where its owner made the change; absent: the platform did. */
  via?: Principal["via"];
  /** The bot asked for it: it is added to what the bot has, and lowers nothing. */
  asked?: true;
}
/** An entry that would not be given, and why. */
export type EntryRefused = Pick<BotGrant, "kind" | "id"> & Pick<NotGivable, "refused">;
export type BotGrantChange = { change: "added" | "removed" | "changed" } & Pick<BotGrant, "kind" | "id" | "label">;
/** A bot's list after a write, and what the write did to it: nothing, for one that was made before. */
export interface GrantsAfter extends TokenOut {
  grants: BotGrant[];
  changes: BotGrantChange[];
}
/** Set when a GitHub token the write took from the bot may still work, until its hour is over: GitHub did not say it ended. */
export interface TokenOut {
  tokenOut?: true;
}

/**
 * What a published bot's agent named, for it to ask its owner for: the service's or the connector's name, and one of the
 * owner's own connections to it. `given`: the bot can use one already. `no_service`: nothing is called that.
 */
export type ConnectionToAsk = { name: string; connector: boolean; found: AskableConnection | "given" | "none" } | "no_service";
/** `tools`: a connector's, all that its owner has approved. */
export type AskableConnection = { id: string; label: string; displayName?: string; tools?: { name: string; digest: string }[] };

/** Every RPC method of Computer, grouped by its caller. */
export interface ComputerRpc {
  // ---------------------------------------------------------------- Org
  /** Work 224: makes an `mc_` Computer the organization's extra machine; once, before anything else reaches it. */
  bindMachine(org: string): Promise<void>;
  // ---------------------------------------------------------------- the organization's first machine's Computer (work 224)
  /**
   * An extra machine's VM is made or woken; true when it is, or already was, on its way up. `billed`: a burst machine,
   * whose awake minutes it reports to billing (step 6); false for an always-on one, paid flat.
   */
  wakeMachine(billed?: boolean): Promise<boolean>;
  /** The first machine's Computer only: each machine by number, its host here or not, and its busy threads (Machines tab). */
  machinesView(): Promise<Array<{ n: number; awake: boolean; busy: number }>>;
  /** An extra machine whose host has captured every thread sleeps: its VM goes, its disks stay a day. False when it was not ready. */
  sleepMachine(): Promise<boolean>;
  start(spec: StartSpec): Promise<void>;
  stop(sessionId: string): Promise<void>;
  /** Relayed as the host's `access` frame. */
  setAccess(sessionId: string, access: Access, admins: string[]): Promise<void>;
  /** Once: the organization's default access as this Computer held it (settings `accessDefault`, `apiAccessDefault`); null where it held none. */
  accessCarry(): Promise<AccessCarry>;
  /** A session's surfaces (design 022 3.1): kept, and sent with its next `api` frame. */
  setSurfaces(sessionId: string, surfaces: SessionSurface[]): Promise<void>;
  /** Org: the knowledge repository; Slack: people or credentials. */
  changed(source: "org" | "slack"): Promise<void>;

  // ---------------------------------------------------------------- a published bot's repositories
  // Who may call is the caller's to decide; these only keep the rows, which the bot's next token is held to.
  botRepositories(bot: string): Promise<BotRepository[]>;
  /**
   * Given with these rights (absent: to read), also when the bot has it with others. Null, and nothing kept, for a
   * repository the organization's installations do not grant; one it has is lowered to read whether they do or not.
   */
  putBotRepository(bot: string, id: number, rights?: RepositoryRights): Promise<(BotRepository & TokenOut) | null>;
  /** Taken back, with the tokens for it; without `id`, all the bot has. */
  removeBotRepository(bot: string, id?: number): Promise<TokenOut>;
  /** The bot has ended for good: every GitHub token it holds is revoked, and its secrets are deleted. Its other grants stay as rows, which nothing uses. */
  endBot(bot: string): Promise<void>;
  /**
   * What the bot reaches on GitHub is another now (design 034 section 2): its list is read again. `revoke`: so is whom it
   * acts as, and every token it holds of an installation that acts for it no more is taken back. Call it once the Account object has the change.
   */
  gitHubIdentityChanged(bot: string, change: { revoke: boolean }): Promise<TokenOut>;

  /** The repository of this name (`owner/name`) as a token for it is asked for, when the bot has it with at least these rights; else null. */
  repositoryForBot(bot: string, fullName: string, rights: RepositoryRights): Promise<GivenRepository | null>;

  // ---------------------------------------------------------------- what a published bot can use (held-for-org/bot-grants.ts)
  // The Org decides who may call, and sends one change to a bot at a time.
  botGrants(bot: string): Promise<BotGrant[]>;
  /** The same of each of `bots`, by id, in one read. */
  grantsOfBots(bots: string[]): Promise<Record<string, BotGrant[]>>;
  /** Whether a bot of `owner`'s could be given all of `grants`: the first that it could not. Writes nothing. */
  givableToBot(q: { owner: string; grants: Pick<PutBotGrant, "kind" | "id" | "tools">[] }): Promise<EntryRefused | null>;
  putBotGrant(put: PutBotGrant): Promise<GrantsAfter | { refused: GiveRefusal }>;
  /** Removing what is not there is the same. */
  removeBotGrant(q: Pick<PutBotGrant, "bot" | "kind" | "id" | "via"> & { owner?: string }): Promise<GrantsAfter>;

  // ---------------------------------------------------------------- SessionLog
  /** Its owed `drain` only: the session's drain is owed here; resolves once delivered, or waiting for the host. */
  drain(sessionId: string): Promise<void>;
  /**
   * A published bot's turn on the platform's models was refused for credits by their provider. True: its owner's plan
   * can serve it, and its messages sent again run there.
   */
  botTurnRefused(sessionId: string): Promise<boolean>;

  // ---------------------------------------------------------------- the API's `/work/results/{id}/file`
  /** One file of the session's workspace read as `member` (workspace-file.ts); 503 while the computer is not reachable. */
  workspaceFile(q: { member: string; sessionId: string; path: string; ifNoneMatch?: string | null }): Promise<Response>;

  // ---------------------------------------------------------------- the API's `/work/threads/{sid}/asks`
  /** The connection to `service` that the published bot of `member` would ask them for (app-connections.ts). */
  connectionToAsk(q: { member: string; service: string; bot: string; used: string[] }): Promise<ConnectionToAsk>;
  /** The repository of this name that a published bot would ask its owner to read. */
  repositoryToAsk(bot: string, fullName: string, rights: RepositoryRights): Promise<{ id: string; label: string } | "given" | "none">;

  // ---------------------------------------------------------------- Live
  watch(sessionId: string, until: number): Promise<void>;
  /** "Send this block so far." */
  block(sessionId: string, blockId: string): Promise<void>;

  // ---------------------------------------------------------------- the Slack actor
  /**
   * `args`: the command's text after its name; for `grant`, the clicked button's action
   * id, with Slack's `triggerId`. `channelId` and `threadTs`: where the command was sent (absent: the
   * session's thread). `link`: `!link <code>`, whose code ModelAccess holds; `member` is the dashboard user
   * it linked the Slack person to.
   */
  command(
    p: Principal,
    c: { name: "secret" | "var" | "claude" | "codex" | "grant" | "link" | "connections"; args: string; sessionId?: string; channelId?: string; threadTs?: string; triggerId?: string },
  ): Promise<{ reply: string; member?: string }>;
  /** Once: spec 43.1. */
  slackCarry(): Promise<SlackCarry>;
  /** Whether this Computer ran the Slack thread `key` (`team:channel:ts`) before the Slack actor knew it: a thread from before tracks and threads. */
  slackThreadRan(key: string): Promise<boolean>;

  // ---------------------------------------------------------------- a Slack thread's writer
  /**
   * What a surface could not show, for the session's log (design 029 S3): the machine is the log's one writer, so the
   * host is asked to record it (`host.record`). Under the same `idempotencyKey` it is recorded once. Answers the
   * host's own code when it refuses (`invalid_request` from a build that does not know the fact, `session_not_found`),
   * `computer_unavailable` when no host answers, undefined once it is recorded. Never wakes a machine.
   */
  record(lost: { idempotencyKey: string; params: { sessionId: string; type: "delivery.failed"; data: Record<string, unknown> } }): Promise<string | undefined>;
  /**
   * An interaction whose state is Computer's (secret, variable, connection and
   * subscription modals and their buttons: a `view_submission`, `s:`, `cn:`, `v:`, `mc:connect`,
   * `md:disconnect`, `cx:connect`, `cx:disconnect`). `sessionId`: a `v:` button's session. The reply is
   * the modal's answer: `errors` keep it open, `view` replaces it.
   */
  interaction(p: Principal, c: { interaction: unknown; sessionId?: string }): Promise<SlackModalReply>;
  /** A person left the workspace, was deactivated or became a guest; their subscriptions go. */
  memberLeft(slackUserId: string): Promise<void>;

  // ---------------------------------------------------------------- connection grants
  /**
   * The names one thread's grant may be stored under (design 029 4.2): its runner key, then its `cs_` id. That order is
   * for a revoke: grants move from the key to the id, so one moved between two deletes is still found by the second.
   * A name of no session here is only itself.
   */
  grantSubjects(subject: string): Promise<string[]>;
  /** The names a person's own grants of a built-in service may be stored under, the one a new one is stored under first. */
  grantorNames(accountId: string, userId: string): Promise<string[]>;
  /** Told who a person of the session API is, before what they ask for: their sessions name them by the member id alone. */
  notePerson(accountId: string, userId: string): Promise<void>;

  // ---------------------------------------------------------------- the CI queue (work 168)
  /**
   * Whether the computer can take CI jobs now. With `wake`, a parked or missing computer is started
   * (the API's wake path), and the answer is `waking` until its host is welcomed.
   */
  ciPrepare(wake: boolean): Promise<CiReadiness>;
  /** One request to oc-ci on the host (`ci-assign`, `ci-status`, `ci-drain`); never throws. */
  ciAsk(req: CiAsk): Promise<CiAnswer>;
  /** CI jobs run here until `until` (epoch ms): the computer is busy (no park, no resize) until then. 0 ends it. */
  ciLease(until: number): Promise<void>;
}

/** The CI queue's requests to oc-ci, as the `ci-*` frames without their id. */
export type CiAsk =
  | { t: "ci-assign"; jobId: string; size: CalvinCiSize; jitConfig: string; reject?: string }
  | { t: "ci-status" }
  | { t: "ci-drain"; cancel?: boolean };

/** oc-ci's answer (`ci-result` without its id); `code` `unavailable` or `timeout` when the host could not be asked. */
export interface CiAnswer {
  ok: boolean;
  code?: string;
  error?: string;
  index?: number;
  status?: CalvinCiStatus;
  drained?: boolean;
}

export type CiReadiness =
  | { state: "ready" }
  /** Started or waking; ask again. */
  | { state: "waking" }
  /** Parked, not asked to wake. */
  | { state: "asleep" }
  /** It cannot take CI jobs (a host too old for protocol 7, or a computer that will not wake). */
  | { state: "unavailable"; reason: string };

/** A Slack modal's answer, as the edge returns it to Slack. */
export interface SlackModalReply {
  errors?: Record<string, string>;
  view?: Record<string, unknown>;
}

// ------------------------------------------------------------------ the Computer's own routes (computerApi)

/**
 * A request to the Computer's own routes: who asks is the one principal (spec 34.3); the rest
 * are facts of the request (the person's name and email, the key a ticket names).
 */
export interface ApiRequest {
  principal: Principal;
  name: string | null;
  email: string | null;
  client: string | null;
  apiKey?: AssertedApiKey;
  requestId: string;
  userAgent?: string | null;
}

/** A thread's connection ask, answered in the app (work 080): its owner's connections, and a grant. */
export type ConnectionsApiOp =
  | { op: "connections.session.get"; sessionId: string; service: string }
  | { op: "connections.session.grant"; sessionId: string; service: string; body: unknown };

export type ApiOp =
  | { op: "me" }
  /** Work 184: the person is typing a new thread's first message; the machine fetches their clones, woken for it when parked. */
  | { op: "prepare" }
  | { op: "ticket"; body: unknown };

/** Inspect's computer read (work 026, 7.3): the machine's state and size and the thread's runner, never waking it. */
export interface SessionComputerOp {
  op: "session.computer";
  sessionId: string;
}

export interface ApiErrorReply {
  code: string;
  message: string;
  retryable?: boolean;
  [field: string]: unknown;
}

export interface ApiReply {
  status: number;
  body?: unknown;
  error?: ApiErrorReply;
}

/** What the dashboard shows of a machine's state; Org's `MachineState`. */
export type PublicComputerState = "provisioning" | "ready" | "parked" | "waking" | "failed" | "deleting";

/** `own`: of the published bot's own GitHub App. It acts for that bot alone. */
export type ActingInstallation = GitHubInstallation & { own?: true };

/** What the edge's AccountDurableObject offers the computer. The self-hosted gateway's stand-in (selfhost/account.ts) implements it. */
export interface AccountStub {
  /** Those that act for a published bot; the organization's when none is named. */
  listGitHubInstallations(bot?: string): Promise<ActingInstallation[]>;
  mintGitHubInstallationToken(input: {
    /** Whom it is for, as in `listGitHubInstallations`: an installation not among those is `not_connected`. */
    bot?: string;
    installationId: string;
    permissions?: Record<string, "read" | "write">;
    permissionsUpTo?: Record<string, "read" | "write">;
    repositories?: string[];
    repositoryIds?: number[];
  }): Promise<GitHubTokenMint>;
  resolveManagedModelCredential(provider: string): Promise<{ id: string; key: string } | null>;
  connectorName(id: string): Promise<string | null>;
  grantableComputerConnections(ownerUserId: string, service: string): Promise<GrantableConnection[]>;
  grantOwnComputerServiceConnection(input: {
    connectionId: string;
    ownerUserId: string;
    scope: "session" | "user";
    subject: string;
    grantedBy: string;
  }): Promise<void>;
  ownComputerConnections(ownerUserIds: string[]): Promise<OwnComputerConnection[]>;
  revokeOwnComputerServiceConnection(input: { connectionId: string; ownerUserIds: string[]; scope: ComputerGrantScope; subject: string }): Promise<number>;
  moveSlackConnections(fromOwnerUserId: string, toOwnerUserId: string): Promise<number>;
  connectionsOfBots(bots: string[]): Promise<Record<string, BotConnection[]>>;
  connectorToAsk(q: { wanted: string; owners: string[]; bot: string }): Promise<ConnectorToAsk | null>;
  giveConnectionToBot(give: GiveConnection): Promise<GiveRefusal | null>;
  givableToBot(list: Pick<GiveConnection, "connectionId" | "owners" | "tools">[]): Promise<NotGivable | null>;
  takeConnectionFromBot(bot: string, connectionId: string): Promise<void>;
}
