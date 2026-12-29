import { useState } from 'react'
import { useInfiniteQuery } from '@tanstack/react-query'
import { derive, type BotUse } from '@opencomputer/sdk/computer'
import { useS, useSurface } from '../hooks'
import { ixOf } from '../store/views'
import { ago } from './day-label'

/** A connection or repository a bot has used, once, whatever was done with it. */
export interface Used extends Pick<BotUse, 'kind' | 'id' | 'label' | 'last'> {
  checkedOut: boolean
}

/** The API's rows are one per operation, the latest first; the column's are one per entry, in that order. */
export function usedOf(uses: readonly BotUse[]): Used[] {
  const by = new Map<string, Used>()
  for (const u of uses) {
    const key = `${u.kind}:${u.id}`
    const had = by.get(key)
    if (!had) by.set(key, { kind: u.kind, id: u.id, label: u.label, last: u.last, checkedOut: u.operation === 'checkout' })
    else if (u.operation === 'checkout') had.checkedOut = true
  }
  return [...by.values()]
}

/** "2h ago", "12 Dec". */
export function agoInWords(at: string | null, now = Date.now()): string {
  const a = ago(at, now)
  return a === 'now' ? 'just now' : /^\d+[mhd]$/.test(a) ? `${a} ago` : a
}

/** What is known of it: a repository it was only given a token for was not seen to be read. */
export function usedLine(u: Used, now = Date.now()): string {
  const last = agoInWords(u.last, now)
  if (u.kind === 'connection') return `Last used ${last}`
  return u.checkedOut ? `Checked out · last used ${last}` : `Given a token ${last}`
}

/** `still`: as it was when first read here, for one who is deciding by it. */
export function useBotUses(bot: string, own: boolean, still = false) {
  const surface = useSurface()
  // Read again once it, or a thread beneath it, has worked since: nothing else changes what it has used.
  const at = useS((s) => {
    const ix = ixOf(s.rows)
    return [s.rows.session.get(bot), ...derive.descendantsOf(ix, bot)].reduce((last, t) => (t && t.lastActiveAt > last ? t.lastActiveAt : last), '')
  })
  const [first] = useState(at)
  const q = useInfiniteQuery({
    queryKey: ['surface', 'bot-uses', bot, still ? first : at],
    queryFn: ({ pageParam }) => surface.botUses(bot, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    enabled: own,
    placeholderData: (held, was) => (was?.queryKey[2] === bot ? held : undefined),
    retry: false,
    ...(still && { staleTime: Infinity }),
  })
  return {
    used: usedOf(q.data?.pages.flatMap((p) => p.uses) ?? []),
    /** When it began to be kept. */
    since: q.data?.pages[0]?.observedSince ?? null,
    reading: q.isLoading,
    failed: q.isError,
    more: q.hasNextPage,
    loading: q.isFetchingNextPage,
    showMore: () => void q.fetchNextPage(),
    again: () => void (q.data ? q.fetchNextPage() : q.refetch()),
  }
}
