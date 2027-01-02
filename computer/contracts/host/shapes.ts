// The gateway ⇄ host contract from protocol 9 (design 029, W1), the shapes host and runner will say to each other too:
// what a session is, where its files and its output go, and what its runner reports. The gateway
// (services/managed-agents) imports this directory. The host still speaks 8, from src/protocol*.ts, until its first
// release at 9; until then this may change with no new number.
//
// That release hashes this file into `runnerWire` (src/host/release.ts), and from then on any edit here, a comment
// included, stops every runner at rollout. So:
// - It holds envelopes only: fields the host reads or forwards by name. What is inside an input is input.ts's; what only
//   the gateway and the host say is frames.ts's.
// - It imports nothing. frames.ts imports it, never the other way.
//
// Invariants:
// - A session is `sessionId` (`cs_…`). `key`, `sessionKey` and `from` are not in 9.
// - What rendering in Slack needs is in `SessionDelivery` and `HostCredentials9.slack`, and in input.ts's `slack-…`
//   forms, nowhere else. 10 removes all three.
// - `storage` and `owner.dir` name what is on disk. Neither changes for the life of the session, whatever is linked.

/** Which agent runs a session's turns. */
export type Harness9 = 'claude' | 'codex';

/** What a restricted session is: a track's own, the one a person's start box opened, or a person's actor. */
export type SessionRole9 = { name: 'track'; trackId: string } | { name: 'start' } | { name: 'actor' };

export type SessionStatus9 = 'starting' | 'idle' | 'busy' | 'stopped' | 'error';

export type PermissionMode9 = 'default' | 'acceptEdits' | 'bypassPermissions' | 'plan' | 'dontAsk' | 'auto';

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
export type SessionDelivery = DeliveryAssignment &
  (
    /** The platform, or nobody. The machine makes no Slack client. */
    | { mode: 'plain' }
    | {
        mode: 'slack';
        team: string;
        channel: string;
        threadTs: string;
        /** What the runner puts in its buttons' ids, for the gateway to find the session by. The old runner key where there is one, so old clicks and new read alike. */
        buttonAddress: string;
        /** The owner's Slack user, for whose name an echo is posted under. Absent: not known. Who may do what is `ApiInput9.authority` (input.ts), never this. */
        ownerSlackId?: string;
      }
  );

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
  speed?: 'fast' | 'standard';
  /** The harness's conversation, as last reported. Absent: a new one. */
  sdkSessionId?: string;
  /** Absent: claude. */
  harness?: Harness9;
  /** Selects a restricted session's tools. Absent: a thread like any other. */
  role?: SessionRole9;
  /** Work 224: which of the organization's machines the runner is on, 1 the first. Absent: it has one machine. */
  machine?: number;
}

/** How the live runner delivers, which a new spec does not change. It proves nothing about what is still on its way to Slack: that is `DrainState` (frames.ts). */
export interface DeliveryReport extends DeliveryAssignment {
  mode: SessionDelivery['mode'];
}

export interface SessionReport9 {
  /** The session the runner serves, as it says itself. */
  sessionId: string;
  status: SessionStatus9;
  sdkSessionId?: string;
  runnerVersion?: string;
  /** The hash of the host-runner frames of the runner's release. */
  runnerWire?: string;
  model?: string;
  effort?: string;
  speed?: 'fast' | 'standard';
  mode?: PermissionMode9;
  harness?: Harness9;
  error?: string;
  /** Running subagents. Absent: 0. */
  subagents?: number;
  /** A shared file's uploads under way. Absent: 0. */
  uploads?: number;
  /** A background command of the agent still runs (its end wakes the agent). Absent: none, or the harness cannot tell. */
  background?: true;
  /** Absent: not known (a runner from before 9, found again by a newer host). The gateway keeps what it last knew. */
  delivery?: DeliveryReport;
  /** What this runner takes, by the names in FEATURES_9 (frames.ts), as `hello.features`: it may be older than its host. */
  features?: string[];
}

/** Held in memory only. */
export interface HostCredentials9 {
  /** Null: no Slack is connected, a pool computer, or the gateway could not read it just now. A runner that holds a token keeps it. */
  slack: { botToken: string; botUserId: string; teamId?: string } | null;
}
