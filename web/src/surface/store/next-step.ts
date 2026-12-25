import type { NeedRow, ProposalRow, ResultRow, SessionRow } from '@opencomputer/sdk/computer'
import { mergeable } from './pulls'
import type { ThreadView } from './views'

// What stands above a thread's text box (design 026 4.3, work 189): the agent's summary, then one
// next step. The app works the step out from the records, first match: a question that waits on the
// person, a suggestion to accept (Done, a move), a pull request that can merge, and last the
// replies the agent suggests.

export type NextStep =
  | { kind: 'need'; need: NeedRow; at: number; of: number }
  | { kind: 'proposal'; proposal: ProposalRow; pull: ResultRow | null }
  | { kind: 'merge'; pull: ResultRow }
  | { kind: 'replies'; replies: string[] }

/** The one open pull request of the thread that a click can merge; of several, none is offered. */
export function onlyMergeable(results: ResultRow[]): ResultRow | null {
  const pulls = results.filter((r) => mergeable(r))
  return pulls.length === 1 ? pulls[0] : null
}

/** `shown`: the question the person turned to, when there are several; else the oldest. */
export function nextStep(thread: ThreadView, shown?: string | null): NextStep | null {
  const { needs, proposals, results, session } = thread
  if (needs.length) {
    const at = Math.max(0, needs.findIndex((n) => n.id === shown))
    return { kind: 'need', need: needs[at], at, of: needs.length }
  }
  const pull = onlyMergeable(results)
  if (proposals.length) return { kind: 'proposal', proposal: proposals[0], pull: proposals[0].type === 'done' ? pull : null }
  // While it works, or once it is done, neither a merge nor a reply is the next thing to do.
  if (thread.done || session.status === 'running' || session.status === 'starting') return null
  const hidden = session.page?.hiddenAt
  // Put away with the rest, unless it came after.
  if (pull && !(hidden && (pull.createdAt ?? '') <= hidden)) return { kind: 'merge', pull }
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
