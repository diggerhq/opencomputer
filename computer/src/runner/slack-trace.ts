// A Slack turn's trace, made on the runner (work 054 fields). Until work 118 the
// gateway minted it and the host added `path` on `deliver`; work 118 moved Slack
// turns onto `turns.send` and the trace went with `deliver` (2026-11-26), so
// runner events lost `surface` and `path` and `sent_at` became the runner's time.
// The runner knows them itself: the session is the Slack thread or channel, the
// message names who and when, and the first turn after this process started is
// the cold one. Both forms of a person's message (person-input.ts) pass here.
//
// Invariants: `slack` means a session rendered to Slack, as the gateway's
// `surfaceOfSpec` (`kind` thread or channel). `path` is `prewarmed` for a claimed
// spare, `resume` for a start with a conversation to resume, `new` otherwise,
// once; `warm` after. The trace id is this runner's own (no gateway event has it).

import type { TraceContext } from '../protocol.js';
import { type TurnPath, uuidv7 } from '../telemetry/envelope.js';

type ColdPath = Exclude<TurnPath, 'warm'>;

/** What a Slack-bound session says about where it lives. */
export interface SlackPlace {
  teamId?: string;
  channel?: string;
}

export class SlackTraces {
  private cold?: ColdPath;

  /** This runner took the session: a claimed spare, or a start (`resumes`: it has a conversation to resume). */
  bound(how: { spare: boolean; resumes: boolean }) {
    this.cold = how.spare ? 'prewarmed' : how.resumes ? 'resume' : 'new';
  }

  /** The trace of a Slack message `m` in session `at`; the first after `bound` takes its cold path. */
  next(m: { userId: string; ts?: string }, at: SlackPlace, now = Date.now()): TraceContext {
    const path: TurnPath = this.cold ?? 'warm';
    this.cold = undefined;
    const ts = Number.parseFloat(m.ts ?? '') * 1000; // a typed message has no `ts`: the runner's time
    return {
      id: uuidv7(now),
      sentAt: Number.isFinite(ts) && ts > 0 ? Math.round(ts) : now,
      receivedAt: now,
      surface: 'slack',
      surfaceWorkspaceId: at.teamId ?? '',
      conversationId: at.channel ?? '',
      personId: m.userId,
      path,
    };
  }
}
