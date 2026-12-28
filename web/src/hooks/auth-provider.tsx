import { useCallback, useEffect, useRef, type ReactNode } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import posthog from 'posthog-js'
import { getMe, refreshSession, switchOrg as switchOrgApi } from '../api/client'
import { ApiError } from '../api/errors'
import { AuthContext, ME_QUERY_KEY } from './useAuth'
import { clearFunnelContext, setFunnelContext } from '../lib/funnel-analytics'
import { forgetSession, holdMe } from '../lib/held-session'
import { setMetaOrg } from '../lib/meta-pixel'

// Session cookies carry a fixed 8h expiry. Re-mint one whenever the user
// comes back to the tab (and on load), throttled so a flurry of focus events
// doesn't hammer the edge. Module-level so it survives provider remounts.
const SESSION_REFRESH_MIN_INTERVAL_MS = 15 * 60_000
let lastSessionRefreshAt = 0
function refreshSessionThrottled() {
  const now = Date.now()
  if (now - lastSessionRefreshAt < SESSION_REFRESH_MIN_INTERVAL_MS) return
  lastSessionRefreshAt = now
  void refreshSession()
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient()

  // /me is server state, so React Query owns it. A 401 throws (see apiFetch)
  // and lands as an error with no data — ProtectedRoute redirects to login.
  const query = useQuery({
    queryKey: ME_QUERY_KEY,
    queryFn: getMe,
    retry: false,
    staleTime: 60_000,
  })
  const { refetch } = query
  // A 401 on a background refetch keeps the previous data around; the session
  // is gone regardless, so treat it as signed out rather than trusting the
  // stale user.
  const unauthorized =
    query.error instanceof ApiError && query.error.status === 401
  const user = unauthorized ? null : (query.data ?? null)

  // Kept on the device for the next visit once `/me` itself has said it.
  const answered = query.isFetchedAfterMount ? query.data : undefined
  useEffect(() => {
    if (unauthorized) forgetSession()
    else if (answered) holdMe(answered)
  }, [unauthorized, answered])

  useEffect(() => {
    if (!user) return
    refreshSessionThrottled()
    const onVisible = () => {
      if (document.visibilityState === 'visible') refreshSessionThrottled()
    }
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('focus', onVisible)
    return () => {
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('focus', onVisible)
    }
  }, [user])

  // Identify the analytics user once /me resolves (external-system sync).
  useEffect(() => {
    if (user?.id) {
      posthog.identify(user.id, { email: user.email, org_id: user.orgId })
      if (user.orgId) {
        posthog.group('organization', user.orgId, { org_id: user.orgId })
      }
      setFunnelContext({ orgId: user.orgId, memberSince: user.memberSince })
      setMetaOrg(user.orgId)
    } else {
      clearFunnelContext()
      setMetaOrg(undefined)
    }
  }, [user])

  const refreshUser = useCallback(async () => {
    await refetch()
  }, [refetch])

  const switchOrg = useCallback(
    async (orgId: string) => {
      await switchOrgApi(orgId)
      // Drop all cached (previous-org) data, then explicitly refetch ['me'] —
      // clear() removes the query but does NOT refetch the active observer, so
      // the shell would otherwise keep showing the old org. Other screens'
      // queries refetch when they re-render against the cleared cache.
      queryClient.clear()
      await refetch()
    },
    [queryClient, refetch],
  )

  // `?org=<id>`: a page opened from the desktop app, on the org the app is
  // in. A member of it lands there; the parameter goes either way.
  const wanted = useRef(new URLSearchParams(window.location.search).get('org'))
  useEffect(() => {
    const org = wanted.current
    if (!org || !user) return
    wanted.current = null
    const url = new URL(window.location.href)
    url.searchParams.delete('org')
    window.history.replaceState(window.history.state, '', url)
    if (org !== user.orgId && user.orgs?.some((o) => o.id === org)) {
      void switchOrg(org).catch(() => {})
    }
  }, [user, switchOrg])

  // A 401 is an expected unauthenticated state, not a surfaced error.
  const error =
    query.error && !unauthorized && !/unauthorized/i.test(query.error.message)
      ? query.error.message
      : null

  return (
    <AuthContext.Provider
      value={{ user, loading: query.isLoading, error, switchOrg, refreshUser }}
    >
      {children}
    </AuthContext.Provider>
  )
}
