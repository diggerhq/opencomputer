import { useEffect } from 'react'
import { Outlet } from 'react-router-dom'
import { WorkSkeleton } from '@/components/work-skeleton'
import { releaseWorks } from '@/from-device/page'
import { useAuth } from '@/hooks/useAuth'

export default function ProtectedRoute() {
  const { user, loading } = useAuth()

  // Not authenticated → use the server-owned login route. Hosted identity
  // providers redirect from there; single-tenant development mode returns a
  // local user from /me and never enters this branch.
  // Carry the requested URL as `returnTo` so the login round-trip lands the
  // user back where they aimed (a shared session link, a /do deferred action)
  // instead of the dashboard. The edge threads it through the WorkOS `state`.
  useEffect(() => {
    if (!loading && !user) {
      releaseWorks()
      const returnTo = window.location.pathname + window.location.search
      window.location.replace(
        returnTo === '/'
          ? '/auth/login'
          : `/auth/login?returnTo=${encodeURIComponent(returnTo)}`,
      )
    }
  }, [loading, user])

  if (loading || !user) return <WorkSkeleton wait="me" />

  return <Outlet />
}
