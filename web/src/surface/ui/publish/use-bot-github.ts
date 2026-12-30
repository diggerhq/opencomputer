import { useEffect, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Refused,
  type BotGitHub,
  type BotGitHubLeft,
} from '@opencomputer/sdk/computer'
import { useSurface } from '../../hooks'
import type { Surface } from '../../store/surface-store'
import { whyNotStarted, type NotStarted } from './github-words'

/** The next page at GitHub, to its owner. */
const nextOf = (github: BotGitHub | undefined) =>
  github?.state === 'awaiting_creation'
    ? github.createUrl
    : github?.state === 'awaiting_install'
      ? github.installUrl
      : undefined

const SOON = 3_000
// A link to GitHub lasts an hour, and each read gives a new one.
const LINK = 30 * 60_000
// As with Slack: by then they are doing something else, and the page asks again when they are back on it.
const WAIT = 5 * 60_000

export const botGitHubQuery = ({ bots }: Surface, bot: string) => ({
  queryKey: ['surface', 'bot-github', bot],
  queryFn: () => bots.github.get(bot),
  retry: false,
})

/** Who a published bot is on GitHub, as the platform says it, and what its owner does about it. */
export function useBotGitHub(bot: string) {
  const surface = useSurface()
  const { bots } = surface
  const client = useQueryClient()
  const read = botGitHubQuery(surface, bot)
  const key = read.queryKey
  // When they went to GitHub: the answer may come while this page is in sight.
  const [away, setAway] = useState<number | null>(null)
  useEffect(() => {
    if (away === null) return
    const t = setTimeout(() => setAway(null), WAIT)
    return () => clearTimeout(t)
  }, [away])
  const [starting, setStarting] = useState(false)
  const [notStarted, setNotStarted] = useState<NotStarted | null>(null)
  const q = useQuery({
    ...read,
    staleTime: 0,
    refetchOnWindowFocus: 'always',
    refetchInterval: ({ state: { data } }) =>
      nextOf(data) ? (away === null ? LINK : SOON) : false,
  })
  const again = () => client.invalidateQueries({ queryKey: key })
  const now = async (github: BotGitHub) => {
    // A read that began before the write would put back what was.
    await client.cancelQueries({ queryKey: key })
    client.setQueryData(key, github)
  }
  const go = (url: string) => {
    setAway(Date.now())
    surface.openExternal(url)
  }
  return {
    github: q.data ?? null,
    read: !q.isPending,
    again,
    starting,
    notStarted,
    forget: () => setNotStarted(null),
    go,
    /** On to GitHub with it. Where the browser opens no page by itself, the row has the same step. */
    async start(account?: number) {
      setStarting(true)
      setNotStarted(null)
      try {
        const github = await bots.github.add(
          bot,
          account === undefined ? {} : { account },
        )
        await now(github)
        const next = nextOf(github)
        if (next) go(next)
      } catch (e) {
        setNotStarted(whyNotStarted(e))
        void again()
      } finally {
        setStarting(false)
      }
    },
    /** Resolves to what is left of it on GitHub, or to why it is still here. */
    async remove(): Promise<
      BotGitHubLeft | { removed: false; message: string }
    > {
      setAway(null)
      setNotStarted(null)
      try {
        const left = await bots.github.remove(bot)
        await now({ state: 'none' })
        return left
      } catch (e) {
        void again()
        return {
          removed: false,
          message:
            e instanceof Refused
              ? whyNotStarted(e).message
              : 'We couldn’t reach the service, so we don’t know whether it was removed.',
        }
      }
    },
  }
}
