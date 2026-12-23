import { describe, expect, it } from 'vitest'
import recording from '../demo-data.json'
import type { Host } from '../host'
import { childrenOf, listSessions } from './reads'

// The session rows as the server answers before the store records parents:
// no `parentSession`, no `doneAt`, and a `parent=` filter it does not know.
const before = (
  recording.replies['/feed'] as { rows: { kind: string; id: string }[] }
).rows.filter((r) => r.kind === 'session')

const hostOf = (answer: (q: URLSearchParams) => unknown[]) =>
  ({
    api: {
      fetch: (path: string) =>
        Promise.resolve(
          Response.json({
            sessions: answer(new URL(path, 'http://x').searchParams),
            nextCursor: null,
          }),
        ),
    },
  }) as unknown as Host

describe('reads on a server that records no parents', () => {
  const host = hostOf(() => before)

  it('lists every thread, its rows without the later fields', async () => {
    const { sessions, more } = await listSessions(host)
    expect(before.length).toBeGreaterThan(0)
    expect(sessions.map((s) => s.id)).toEqual(before.map((s) => s.id))
    expect(sessions.every((s) => s.doneAt === undefined)).toBe(true)
    expect(more).toBe(false)
  })

  it('does not take every thread for the children of one', async () => {
    expect(await childrenOf(host, before[0].id)).toBeNull()
  })
})

describe('children, once parents are recorded', () => {
  const [parent, child] = before
  const host = hostOf((q) =>
    [
      { ...parent, parentSession: null },
      { ...child, parentSession: parent.id },
    ].filter((s) => s.parentSession === q.get('parent')),
  )

  it('are the threads under it, or none', async () => {
    expect((await childrenOf(host, parent.id))?.map((s) => s.id)).toEqual([
      child.id,
    ])
    expect(await childrenOf(host, child.id)).toEqual([])
  })
})
