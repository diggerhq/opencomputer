import { SELFHOST } from '@/lib/selfhost'
import { lazy, Suspense, useEffect } from 'react'
import {
  Routes,
  Route,
  Navigate,
  useLocation,
  useSearchParams,
} from 'react-router-dom'
import { AuthProvider } from './hooks/auth-provider'
import Work from './surface/Work'
import ProtectedRoute from './components/ProtectedRoute'
import OldSessionRedirect from './components/old-session-redirect'
import PaywallGuard from './components/paywall-guard'
import { WorkSkeleton } from './components/work-skeleton'
import { notifyError } from './lib/errors'
import { metaPageView } from './lib/meta-pixel'
import { appReturn, dropAppReturn } from './surface/ui/publish/app-return'
import { whyBackHome } from './surface/ui/publish/github-words'

// Route pages are code-split so the initial bundle stays small.
const APIKeys = lazy(() => import('./pages/APIKeys'))
const Settings = lazy(() => import('./pages/Settings'))
const Billing = lazy(() => import('./pages/Billing'))
const CI = lazy(() => import('./pages/CI'))
const Machines = lazy(() => import('./pages/Machines'))
const DeferredAction = lazy(() => import('./pages/DeferredAction'))
const Home = lazy(() => import('./managed-agents/Home'))
const ManagedComputerSecrets = lazy(
  () => import('./managed-agents/ComputerSecrets'),
)
const ManagedComputerConnect = lazy(
  () => import('./managed-agents/ComputerConnect'),
)
const RailLayout = lazy(() => import('./components/rail-layout'))
const ManagedAgentConnections = lazy(
  () => import('./managed-agents/Connections'),
)

// `app.opencomputer.dev/?ci=1` drops into CI's onboarding (work 168): GitHub
// and Max, no coding agent. It survives the login round-trip via returnTo.
function HomeRoute() {
  const [searchParams] = useSearchParams()
  // GitHub sent someone back who may not be told which bot it was for.
  useEffect(() => {
    const back = appReturn()
    if (back?.from !== 'github' || !back.reason) return
    dropAppReturn()
    notifyError(whyBackHome(back.reason))
  }, [])
  if (searchParams.get('ci') === '1') return <Navigate to="/ci" replace />
  return <Home />
}

// `/computer` and `/computer/status` are gone; their links land home with the
// query intact, so an older Slack install redirect's `?slack=` still reads.
function RetiredComputerRedirect() {
  const { search } = useLocation()
  return <Navigate to={{ pathname: '/', search }} replace />
}

function MetaPageViews() {
  const { pathname } = useLocation()
  useEffect(() => metaPageView(pathname), [pathname])
  return null
}

export default function App() {
  return (
    <AuthProvider>
      <MetaPageViews />
      <Routes>
        {/* Deferred-action executor — outside ProtectedRoute so the anonymous
            branch can fire analytics + capture returnTo before login. */}
        <Route path="do" element={<DeferredAction />} />
        <Route element={<ProtectedRoute />}>
          {/* No plan and no live trial: only setup's pay step, Billing and
              Settings open (169). */}
          <Route element={<PaywallGuard />}>
            {/* Landing is chosen before any shell, so the old sidebar never
              paints while auth or setup status is still unknown. */}
            <Route
              index
              element={
                <Suspense fallback={<WorkSkeleton wait="chunk" />}>
                  <HomeRoute />
                </Suspense>
              }
            />
            <Route
              path="getting-started"
              element={
                <Suspense fallback={<WorkSkeleton wait="chunk" />}>
                  <HomeRoute />
                </Suspense>
              }
            />
            {/* The retired computer page's links (bookmarks, old emails). */}
            <Route path="computer" element={<RetiredComputerRedirect />} />
            <Route
              path="computer/status"
              element={<RetiredComputerRedirect />}
            />
            <Route path="computer/work/*" element={<Work />} />
            {/* The old session pages' links (opc prints them). */}
            <Route
              path="computer/sessions/*"
              element={<OldSessionRedirect />}
            />
            {/* Every other page opens in the same rail. */}
            <Route
              element={
                <Suspense fallback={<WorkSkeleton wait="chunk" />}>
                  <RailLayout />
                </Suspense>
              }
            >
              <Route
                path="computer/secrets"
                element={<ManagedComputerSecrets />}
              />
              {/* A Slack thread's Grant button (work 080). */}
              <Route
                path="computer/connect"
                element={<ManagedComputerConnect />}
              />
              <Route
                path="managed-agents/connections"
                element={<ManagedAgentConnections />}
              />
              <Route path="api-keys" element={<APIKeys />} />
              <Route
                path="billing"
                element={SELFHOST ? <Navigate to="/" replace /> : <Billing />}
              />
              <Route
                path="ci"
                element={SELFHOST ? <Navigate to="/" replace /> : <CI />}
              />
              <Route
                path="machines"
                element={SELFHOST ? <Navigate to="/" replace /> : <Machines />}
              />
              <Route path="settings" element={<Settings />} />
            </Route>
          </Route>
        </Route>
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </AuthProvider>
  )
}
