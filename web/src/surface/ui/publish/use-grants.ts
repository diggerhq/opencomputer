import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Refused,
  type BotGrants,
  type NeedRow,
} from '@opencomputer/sdk/computer'
import { useS, useSurface } from '../../hooks'
import { keyOf, whyNotChanged, type Entry } from './publish-form'

// A yes to an ask is answered before what it gives is on the list.
const UNTIL_GIVEN_MS = [0, 1_000, 2_000, 4_000, 8_000]

const keyFor = (bot: string) => ['surface', 'bot-grants', bot]

/** What a published bot can use, for its owner. A change resolves to what its owner is to know of it: why it did not go through, or what the platform says of one that did. */
export function useGrants(bot: string) {
  const { bots } = useSurface()
  const client = useQueryClient()
  const q = useQuery({
    queryKey: keyFor(bot),
    queryFn: () => bots.grants.list(bot),
    retry: false,
  })
  const again = () => client.invalidateQueries({ queryKey: keyFor(bot) })
  const until = async (
    e: Pick<BotAsk['proposal'], 'kind' | 'id' | 'rights'>,
  ) => {
    for (const wait of UNTIL_GIVEN_MS) {
      await new Promise((done) => setTimeout(done, wait))
      await again()
      const now = client.getQueryData<BotGrants>(keyFor(bot))
      const has = now?.grants.find((g) => keyOf(g) === keyOf(e))
      // One it could read is on the list before the write is.
      if (has && (e.rights !== 'write' || has.rights === 'write')) return
    }
  }
  const change = async (
    write: (rev: number) => Promise<BotGrants>,
  ): Promise<string | null> => {
    if (!q.data) return null
    try {
      const now = await write(q.data.rev)
      client.setQueryData(keyFor(bot), now)
      return now.notice ?? null
    } catch (e) {
      void again()
      if (e instanceof Refused && e.code === 'conflict')
        return 'Not changed: this list had changed meanwhile. This is how it is now.'
      return e instanceof Refused
        ? `Not changed. ${whyNotChanged(e)}`
        : 'We couldn’t reach the service, so we don’t know whether it changed.'
    }
  }
  return {
    grants: q.data?.grants ?? null,
    failed: q.isError,
    again,
    /** Reads the list until `e` is on it, for some seconds. */
    until,
    add: (e: Entry) => change((rev) => bots.grants.put(bot, e, { rev })),
    /** A secret by its value, which no answer holds. */
    give: (name: string, value: string, file: boolean) =>
      change((rev) =>
        bots.grants.put(
          bot,
          { kind: 'secret', id: name },
          { rev, value, ...(file ? { file } : {}) },
        ),
      ),
    remove: (e: Entry) => change((rev) => bots.grants.remove(bot, e, { rev })),
  }
}

/** A need by which a published bot asks its owner for something it cannot reach. */
export type BotAsk = NeedRow & { proposal: NonNullable<NeedRow['proposal']> }

const isAsk = (n: NeedRow): n is BotAsk => n.state === 'open' && !!n.proposal

/** What it waits for its owner's yes to, the oldest first. */
export function useAsks(bot: string): BotAsk[] {
  const needs = useS((s) => s.rows.need)
  return [...needs.values()]
    .filter((n) => n.sessionId === bot)
    .filter(isAsk)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
}
