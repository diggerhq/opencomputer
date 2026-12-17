import type { StoreApi } from 'zustand/vanilla'
import type { Client, MutationArgs, MutationName } from '@opencomputer/sdk/computer'
import { mergeable, pullNumber, revertOf, underWay } from './pulls'
import type { State, Toast } from './surface-state'

// A queued mutation, shown at once over the rows the server last sent.
export type Mutate = <N extends MutationName>(name: N, args: MutationArgs[N]) => ReturnType<Client['mutate']>

// Results and their merge (work 171 §3.3, item 9): merging a pull request,
// reverting it, and an undo that, for a merge, is its revert.
export function resultsAndMerge({
  me,
  store,
  mutate,
  toast,
}: {
  me: string
  store: StoreApi<State>
  mutate: Mutate
  toast: (t: Omit<Toast, 'id'>) => void
}) {
  const get = store.getState
  const set = store.setState
  const actions = {
    // A merge is undone on GitHub: its revert.
    undo(opId: string) {
      const op = get().rows.op.get(opId)
      if (op?.name === 'result.merge') return actions.revert((op.args as { resultId: string }).resultId)
      mutate('undo', { opId })
    },
    // Work 118: one click merges the pull request as the person saw it. Nothing is asked first; Undo reverts it.
    merge(resultId: string) {
      const r = get().rows.result.get(resultId)
      if (!r || !mergeable(r)) return
      const unmerged = { ...get().unmerged }
      delete unmerged[resultId]
      set({ unmerged })
      // `head`: what they saw; `at`: when they clicked, so one queued offline does not land much later.
      const head = r.pull?.head
      const sent = mutate('result.merge', { resultId, ...(head ? { head } : {}), at: Date.now() })
      const n = pullNumber(r) ?? ''
      sent.settled.then(
        () => {
          // Theirs offers Undo. One found already merged (on GitHub, or by someone else) is not theirs to undo.
          const mine = get().rows.result.get(resultId)?.pull?.merge?.by === `user:${me}`
          toast(mine ? { text: `Merged #${n}`, undo: () => actions.revert(resultId) } : { text: `#${n} was already merged` })
        },
        () => {},
      )
    },
    revert(resultId: string) {
      const r = get().rows.result.get(resultId)
      if (!r || r.state !== 'merged' || underWay(r)) return
      mutate('result.revert', { resultId }).settled.then(
        () => {
          const now = get().rows.result.get(resultId)
          const revert = now ? revertOf(now) : null
          if (!revert) return
          if (revert.merged) toast({ text: `Reverted with #${revert.number}` })
          else toast({ text: `Not reverted: #${revert.number} is open on GitHub${revert.why ? ` (${revert.why.replace(/\.$/, '')})` : ''}`, tone: 'error' })
        },
        () => {},
      )
    },
  }
  return actions
}
