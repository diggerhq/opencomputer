// What a runner reads of its session's spec: its id, the names of its files, and the Slack thread it renders into, or
// none. Everything in the runner that needs one of these asks here, so the spec's own shape (`storage`, `delivery`) is
// known in this file alone.
//
// Invariants:
// - whether a session has a Slack target is `delivery.mode` and nothing else: never its origin, never its owner;
// - `buttonAddress` is what the gateway decodes from a pressed button, also one posted before a release: its bytes, and
//   every name in `storage`, are pinned by spec-view.test.ts;
// - nothing is kept: the host may replace a spec's owner while the session runs, so a view is taken when it is needed.

import type { EffortLevel, SessionSpec } from '../protocol.js';
import { safeKey } from '../workspaces/index.js';
import type { SessionInfo } from './session-types.js';

/** The Slack thread a session's output is delivered to. */
export interface SlackTarget {
  team: string;
  channel: string;
  threadTs: string;
  /** Absent when it is not known. What anyone may do is never read from it (`ApiInput9.authority`). */
  ownerSlackId?: string;
}

export interface SpecView {
  id: string;
  /** `dir`: its thread name, and its directory under ~/attachments. `codex`: its CODEX_HOME's name (codex-home.ts). */
  storage: { dir: string; codex: string };
  /** What its Slack buttons carry, for the gateway to find it by. */
  buttonAddress: string;
  slack?: SlackTarget;
}

/** The names a Session goes by, from its info: a machine without a gateway (src/main.ts) has a key alone. */
export const sessionNames = ({ key, dir }: Pick<SessionInfo, 'key' | 'dir'>) => ({ dir: dir ?? safeKey(key), buttonAddress: key });

/** Where the session's output goes in Slack; undefined: nowhere, and no Slack client is made. */
export function renderTarget({ delivery: d }: SessionSpec): SlackTarget | undefined {
  return d.mode === 'slack' ? { team: d.team, channel: d.channel, threadTs: d.threadTs, ownerSlackId: d.ownerSlackId } : undefined;
}

export const specView = (s: SessionSpec): SpecView => ({
  id: s.sessionId,
  storage: { dir: s.storage.dir, codex: s.storage.codexName },
  buttonAddress: s.delivery.mode === 'slack' ? s.delivery.buttonAddress : s.sessionId,
  slack: renderTarget(s),
});

/** What a Session is made with. */
export function sessionInfo(s: SessionSpec & { forkPath: string; began?: boolean }): SessionInfo {
  const { storage, buttonAddress, slack } = specView(s);
  return {
    key: buttonAddress,
    dir: storage.dir,
    kind: 'thread',
    channel: slack?.channel,
    threadTs: slack?.threadTs,
    teamId: slack?.team,
    userId: slack?.ownerSlackId,
    cwd: s.forkPath,
    title: s.title,
    mode: s.mode,
    model: s.model,
    effort: s.effort as EffortLevel | undefined,
    speed: s.speed,
    sdkSessionId: s.sdkSessionId,
    began: s.began,
  };
}
