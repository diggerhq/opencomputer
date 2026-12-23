import { useContext } from 'react'
import { Navigate, Outlet, useLocation } from 'react-router-dom'
import { AuthContext } from '@/hooks/useAuth'
import { useCreditState } from '@/hooks/useCreditState'
import { paywallRedirect } from '@/lib/paywall'

/**
 * The setup paywall's route guard (169): an organization with no Pro or Max
 * plan and no live trial can't use the app until it subscribes (see
 * paywallRedirect for where it goes). Lets every page through until billing
 * answers: most organizations have a plan, and waiting on it would hold up
 * every load. The edge refuses work for
 * an unpaid organization on its own; this only keeps the app from showing
 * pages it can't use.
 */
export default function PaywallGuard() {
  const { pathname } = useLocation()
  const computerEnabled =
    useContext(AuthContext)?.user?.computerEnabled ?? false
  const { needsPlan } = useCreditState()
  const to = paywallRedirect(pathname, { needsPlan, computerEnabled })
  if (to) return <Navigate to={to} replace />
  return <Outlet />
}
