import type { ApiEvent, Ask, NeedRow, Pending, ProposalRow, ResultRow, SessionRow } from '@opencomputer/sdk/computer'
import { mergeable } from './pulls'
import type { Refused } from './transcript'
import type { ThreadView } from './views'

// What stands above a thread's text box (design 026 4.3, work 189): the agent's summary, then one
// next step. The app works the step out from the records, first match: a tool call the turn is paused
// on (an approval), the person's own message the host refused (it did not go, and they may think it
// did), a question that waits on the person, a suggestion to accept (a move), a pull request that can merge, and last the
// replies the agent suggests. A proposed Done is not here: the line under the box offers Done (work 198).

export type NextStep =
  | { kind: 'approval'; ask: Ask }
  | { kind: 'unsent'; refused: Refused[] }
  | { kind: 'need'; need: NeedRow; at: number; of: number; next: string }
  | { kind: 'proposal'; proposal: ProposalRow }
  | { kind: 'merge'; pull: ResultRow }
  | { kind: 'replies'; replies: string[] }

export type OfBot = Pick<ThreadView, 'needs' | 'proposals'>

/** The one open pull request of the thread that a click can merge; of several, none is offered. */
export function onlyMergeable(results: ResultRow[]): ResultRow | null {
  const pulls = results.filter((r) => mergeable(r))
  return pulls.length === 1 ? pulls[0] : null
}

/** `shown`: the question the person turned to, when there are several; else the oldest. */
/** `refused`: the person's refused messages still to act on (`refusedNow`). */
/** `ofBot`: on a bot's page, what is asked on the bot's own thread and proposed to it: that thread is not the one read there. */
export function nextStep(thread: ThreadView, shown?: string | null, refused: Refused[] = [], ofBot: OfBot = { needs: [], proposals: [] }): NextStep | null {
  const { proposals, results, session } = thread
  // What a published bot asks to use has its own card (BotAsks).
  const needs = [...thread.needs, ...ofBot.needs].filter((n) => !n.proposal)
  // The turn stands still until it is answered, so it comes before anything else.
  if (thread.ask?.kind === 'approval') return { kind: 'approval', ask: thread.ask }
  if (refused.length) return { kind: 'unsent', refused }
  if (needs.length) {
    const at = Math.max(0, needs.findIndex((n) => n.id === shown))
    return { kind: 'need', need: needs[at], at, of: needs.length, next: needs[(at + 1) % needs.length].id }
  }
  const proposal = [...proposals, ...ofBot.proposals].find((p) => p.type !== 'done')
  if (proposal) return { kind: 'proposal', proposal }
  // While it works, or once it is done, neither a merge nor a reply is the next thing to do.
  if (thread.done || session.status === 'running' || session.status === 'starting') return null
  const finished = proposals.length > 0
  const hidden = session.page?.hiddenAt
  const pull = onlyMergeable(results)
  // Dismissed with the last question or suggestion, unless it came after.
  if (pull && !(!finished && hidden && (pull.createdAt ?? '') <= hidden)) return { kind: 'merge', pull }
  // Finished, the next thing is Done, under the box.
  if (finished) return null
  // A tool's own question is on screen in the conversation: a reply would not answer it.
  if (session.page?.replies.length && !hidden && !thread.ask) return { kind: 'replies', replies: session.page.replies }
  return null
}

const HOUR = 3_600_000
// The agent writes it at the end of a turn, so one much older than the turn's end is from before it.
const SAME_TURN = 10 * 60_000

/** Whether the summary may be behind the thread, so its age is worth a line. */
export function agedSummary(session: SessionRow, now = Date.now()): boolean {
  const at = Date.parse(session.page?.at ?? '')
  if (!(now - at >= HOUR)) return false
  if (session.status === 'running' || session.status === 'starting') return true
  return Date.parse(session.lastTurn?.endedAt ?? '') - at > SAME_TURN
}

/**
 * When the person last wrote, if that is after the agent wrote or confirmed the summary: what it says
 * is then from before their message. `Infinity` for a message still being sent. Null when it is current.
 * Counted: a message being sent or waiting in the inbox, and one received after the summary's time.
 * Not counted: what the platform or another agent passes to the thread, and a message refused.
 */
export function summaryBehind(session: SessionRow, events: readonly ApiEvent[], pending: readonly Pending[]): number | null {
  if (pending.some((p) => (p.kind === 'turn' || p.kind === 'session') && p.sessionId === session.id)) return Infinity
  const waiting = session.inbox.filter((i) => i.kind === 'turn' && !i.error && !i.by.startsWith('agent:') && i.by !== 'platform')
  if (waiting.length) return Date.parse(waiting[waiting.length - 1].at)
  const at = session.page?.at
  if (!at) return null
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]
    if (e.createdAt <= at) break
    if (e.type !== 'message.received' || e.actor?.via === 'platform' || e.actor?.id === 'platform' || e.actor?.via === 'agent') continue
    return Date.parse(e.createdAt)
  }
  return null
}

const TURN_ENDED = new Set(['turn.completed', 'turn.failed', 'turn.cancelled'])

/**
 * Whether a summary that is behind waits out of sight for the agent: only for who sent the message and
 * is still here, and only while the agent works on it. Whoever comes back meanwhile, or finds a turn
 * that ended without a new one, sees the old one, marked as from before: never nothing.
 * `here`: since when the person has been looking at the thread.
 */
export function summaryWaits(session: SessionRow, events: readonly ApiEvent[], behind: number | null, here: number): boolean {
  if (behind === null || behind < here) return false
  if (behind === Infinity || session.inbox.some((i) => i.kind === 'turn' && !i.error)) return true
  return !events.some((e) => TURN_ENDED.has(e.type) && Date.parse(e.createdAt) >= behind)
}
