import { useEffect, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { BotSlack } from '@opencomputer/sdk/computer'
import { useSurface } from '../../hooks'
import type { Surface } from '../../store/surface-store'
import {
  notTakenOut,
  refusedToken,
  whyNotMade,
  type NotMade,
} from './slack-words'

const SOON = 3_000
// A link to Slack's Allow page lasts an hour, and each read gives a new one.
const LINK = 30 * 60_000
// Someone who has not allowed it by then is doing something else: the page asks again when they are back on it.
const WAIT = 5 * 60_000

export const botSlackQuery = ({ bots }: Surface, bot: string) => ({
  queryKey: ['surface', 'bot-slack', bot],
  queryFn: () => bots.slack.get(bot),
  retry: false,
})

/** A published bot's own Slack app, as the platform says it, and what its owner does with it. */
export function useBotSlack(bot: string) {
  const surface = useSurface()
  const { bots } = surface
  const client = useQueryClient()
  const read = botSlackQuery(surface, bot)
  const key = read.queryKey
  // When Allow was pressed: the answer may come while this page is in sight.
  const [allowed, setAllowed] = useState<number | null>(null)
  const stopWaiting = () => setAllowed(null)
  useEffect(() => {
    if (allowed === null) return
    const t = setTimeout(() => setAllowed(null), WAIT)
    return () => clearTimeout(t)
  }, [allowed])
  const [making, setMaking] = useState(false)
  const [notMade, setNotMade] = useState<NotMade | null>(null)
  const q = useQuery({
    ...read,
    staleTime: 0,
    refetchOnWindowFocus: 'always',
    refetchInterval: ({ state: { data } }) =>
      data?.state === 'creating' || (allowed !== null && data?.installUrl)
        ? SOON
        : data?.installUrl
          ? LINK
          : false,
  })
  const again = () => client.invalidateQueries({ queryKey: key })
  const now = async (slack: BotSlack) => {
    // A read that began before the write would put back what was.
    await client.cancelQueries({ queryKey: key })
    client.setQueryData(key, slack)
  }
  return {
    slack: q.data ?? null,
    read: !q.isPending,
    failed: q.isError && !q.data,
    again,
    making,
    /** Why the last token made no app. */
    notMade,
    forget: () => setNotMade(null),
    /** Allow was pressed and Slack has not answered. */
    waiting: allowed !== null && !!q.data?.installUrl,
    stopWaiting,
    /** The token goes into this one call, and is kept nowhere. */
    async make(configurationToken: string) {
      setMaking(true)
      setNotMade(null)
      stopWaiting()
      try {
        const slack = await bots.slack.add(bot, { configurationToken })
        await now(slack)
        setNotMade(refusedToken(slack))
      } catch (e) {
        setNotMade(whyNotMade(e))
        void again()
      } finally {
        setMaking(false)
      }
    },
    allow(url: string) {
      setAllowed(Date.now())
      surface.openExternal(url)
    },
    /** Resolves to whether it is gone, and what there is to say about it. */
    async remove(): Promise<{ gone: boolean; said: string | null }> {
      stopWaiting()
      try {
        const left = await bots.slack.remove(bot)
        await now({ state: 'none', team: q.data?.team })
        // The workspace may have been the removed app's own.
        void again()
        return { gone: true, said: left?.message ?? null }
      } catch (e) {
        void again()
        return { gone: false, said: notTakenOut(e) }
      }
    },
  }
}

export type UseBotSlack = ReturnType<typeof useBotSlack>
