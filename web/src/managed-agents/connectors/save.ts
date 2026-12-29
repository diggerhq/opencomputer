import type { Grant } from './api'
import type { Places } from './accounts'

/** One request of a save, and what it is to the person: "all your threads, on". */
export type Step = { what: string; act: () => Promise<unknown> }

const THREAD = 'one single thread, off'

/** What the steps are, single threads counted. */
function list(steps: Step[]) {
  const threads = steps.filter((step) => step.what === THREAD).length
  const rest = steps.filter((step) => step.what !== THREAD || threads === 1)
  return [
    ...rest.map((step) => step.what),
    ...(threads > 1 ? [`${threads} single threads, off`] : []),
  ].join('; ')
}

/** A save that stopped partway: what is so now, what is not, and why. */
export class SaveError extends Error {
  readonly reason: unknown
  constructor(done: Step[], left: Step[], reason: unknown) {
    const why = reason instanceof Error ? reason.message : ''
    super(
      [
        done.length
          ? `Saved: ${list(done)}. Not saved: ${list(left)}.`
          : 'Nothing was saved.',
        why,
      ]
        .filter(Boolean)
        .join(' '),
    )
    this.name = 'SaveError'
    this.reason = reason
  }
}

/** One after the other: the platform has no request for all of it, so what stopped it is told. */
export async function saveAll(steps: Step[]) {
  for (const [i, step] of steps.entries())
    try {
      await step.act()
    } catch (error) {
      throw new SaveError(steps.slice(0, i), steps.slice(i), error)
    }
}

/** The places that were unticked. They come first in a save: what is taken away must not wait on what is given. */
export function stops(
  grants: Grant[],
  places: Places,
  org: string,
  stop: (grant: Grant) => Promise<unknown>,
): Step[] {
  const each = (scope: string, what: string): Step[] =>
    grants
      .filter((grant) => grant.scope === scope)
      .map((grant) => ({ what, act: () => stop(grant) }))
  return [
    ...(places.everyone ? [] : each('everyone', `everyone at ${org}, off`)),
    ...(places.mine ? [] : each('user', 'all your threads, off')),
    ...(places.threads ? [] : each('session', THREAD)),
  ]
}
