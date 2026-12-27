// What a runner reads of its session's spec: its id, the names of its files, and the Slack thread it renders into, or
// none. Everything in the runner that needs one of these asks here, so the spec's own shape (`kind`, and a `key` that is
// the id, an address and a file name at once) is known in this file alone. Host protocol 9 says each apart (`sessionId`,
// `storage`, `delivery`); at its release what is read here changes, and what is given does not.
//
// Invariants:
// - whether a session has a Slack target is decided by `slackTarget` and never by `kind` elsewhere;
// - `buttonAddress` is what the gateway decodes from a pressed button, also one posted before this release: its bytes, and
//   every name in `storage`, are pinned by spec-view.test.ts;
// - nothing is kept: the host may replace a spec's owner while the session runs, so a view is taken when it is needed.

import type { SessionSpec } from '../protocol.js';
import { safeKey } from '../workspaces/index.js';
import type { SessionInfo } from './session-types.js';

/** The Slack conversation a session was started in. */
export interface SlackTarget {
  team?: string;
  channel: string;
  /** Absent at the top level of a code channel. */
  threadTs?: string;
  /** Absent for a thread whose owner has no Slack user we know. */
  ownerSlackId?: string;
}

export interface SessionNames {
  /** `dir`: its thread name, and its directory under ~/attachments. `codex`: what its CODEX_HOME is named by (codex-home.ts). */
  storage: { dir: string; codex: string };
  /** What its Slack buttons carry, for the gateway to find it by. */
  buttonAddress: string;
}

export interface SpecView extends SessionNames {
  /** The public id (`cs_`); the key while it has none, as host/api-host.ts names it. */
  id: string;
  /** What `SP_SESSION_KEY`, the reports and the telemetry call it. */
  key: string;
  slack?: SlackTarget;
}

/** The names that follow from a session's key, for what holds its info and not its spec. */
export const sessionNames = ({ key }: Pick<SessionInfo, 'key'>): SessionNames => ({ storage: { dir: safeKey(key), codex: key }, buttonAddress: key });

function slackTarget({ kind, channel, threadTs, teamId, owner }: SessionSpec): SlackTarget | undefined {
  if (kind === 'api' || !channel) return undefined;
  return { team: teamId, channel, threadTs: kind === 'channel' ? undefined : threadTs, ownerSlackId: owner.slackUserId };
}

export const specView = (s: SessionSpec): SpecView => ({ ...sessionNames(s), id: s.sessionId ?? s.key, key: s.key, slack: slackTarget(s) });

/**
 * The target a session renders into. Slack streams a reply to a person, so a thread whose owner has no Slack user has a
 * target, where the gateway posts its secret and connection requests, and renders nowhere.
 */
export const renderTarget = (s: SessionSpec): SlackTarget | undefined => {
  const { slack } = specView(s);
  return slack?.ownerSlackId ? slack : undefined;
};

/** What a Session is made with. */
export function sessionInfo(s: SessionSpec & { forkPath: string; began?: boolean }): SessionInfo {
  const { key, slack } = specView(s);
  return {
    key,
    kind: slack && !slack.threadTs ? 'channel' : 'thread',
    channel: slack?.channel,
    threadTs: slack?.threadTs,
    teamId: slack?.team,
    userId: s.owner.slackUserId,
    cwd: s.forkPath,
    title: s.title,
    mode: s.mode,
    model: s.model,
    effort: s.effort,
    speed: s.speed,
    sdkSessionId: s.sdkSessionId,
    began: s.began,
  };
}
