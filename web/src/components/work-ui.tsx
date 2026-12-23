import { useQuery } from '@tanstack/react-query'
import { lazy } from 'react'
import { useAuth } from '@/hooks/useAuth'
import { askedUi, chooseUi, withoutAsk } from '@/work-ui'
import { WorkSkeleton } from './work-skeleton'

// The fork of the temporary gate described in src/work-ui.ts (work 174, 4.2):
// one of two trees, each its own chunk, so a person downloads only theirs.
const Tracks = lazy(() => import('@/surface/web'))
const Things = lazy(() => import('@/surface-things/web'))

// As both trees decide it (their web.tsx): recorded data, no API.
const DEMO =
  import.meta.env.VITE_PREVIEW === '1' ||
  (import.meta.env.DEV && new URLSearchParams(location.search).has('fake'))

async function choose() {
  const { pathname, search } = location
  const ui = await chooseUi({
    search,
    fetch: (input, init) => fetch(input, init),
    demo: DEMO,
  })
  // The address the person may have moved to meanwhile keeps its own parameters.
  if (askedUi(search) && !DEMO && location.pathname === pathname)
    history.replaceState(
      history.state,
      '',
      withoutAsk(pathname, location.search),
    )
  return ui
}

export default function WorkUi() {
  const { user } = useAuth()
  // Per org, as the pref is: switching org clears the query cache (useAuth).
  const { data: ui } = useQuery({
    queryKey: ['work-ui', user?.orgId],
    queryFn: choose,
    enabled: !!user,
    staleTime: Infinity,
    gcTime: Infinity,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  })
  if (!ui) return <WorkSkeleton />
  return ui === 'things' ? <Things /> : <Tracks />
}
