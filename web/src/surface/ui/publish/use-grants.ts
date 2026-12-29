import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Refused,
  type BotGrants,
  type NeedRow,
} from '@opencomputer/sdk/computer'
import { useS, useSurface } from '../../hooks'
import { sayFailure } from '../../store/failure-text'
import { sentence, type Entry } from './publish-form'

const keyFor = (bot: string) => ['surface', 'bot-grants', bot]

/** What a published bot can use, for its owner. A change that did not go through resolves to why. */
export function useGrants(bot: string) {
  const { bots } = useSurface()
  const client = useQueryClient()
  const q = useQuery({
    queryKey: keyFor(bot),
    queryFn: () => bots.grants.list(bot),
    retry: false,
  })
  const again = () => client.invalidateQueries({ queryKey: keyFor(bot) })
  const change = async (
    write: (rev: number) => Promise<BotGrants>,
  ): Promise<string | null> => {
    if (!q.data) return null
    try {
      client.setQueryData(keyFor(bot), await write(q.data.rev))
      return null
    } catch (e) {
      void again()
      if (e instanceof Refused && e.code === 'conflict')
        return 'Not changed: this list had changed meanwhile. This is how it is now.'
      return e instanceof Refused
        ? `Not changed. ${sentence(sayFailure(e))}`
        : 'We couldn’t reach the service, so we don’t know whether it changed.'
    }
  }
  return {
    grants: q.data?.grants ?? null,
    failed: q.isError,
    again,
    add: (e: Entry) => change((rev) => bots.grants.put(bot, e, { rev })),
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
