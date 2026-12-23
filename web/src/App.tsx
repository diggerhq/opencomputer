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
import ProtectedRoute from './components/ProtectedRoute'
import AppShell from './components/app-shell'
import OldSessionRedirect from './components/old-session-redirect'
import PublicTemplateRoute from './components/PublicTemplateRoute'
import PaywallGuard from './components/paywall-guard'
import { templateDeployPathFromSearch } from './managed-agents/templates'
import { WorkSkeleton } from './components/work-skeleton'
import WorkUi from './components/work-ui'
import { metaPageView } from './lib/meta-pixel'

// Route pages are code-split so the initial bundle stays small.
const APIKeys = lazy(() => import('./pages/APIKeys'))
const Settings = lazy(() => import('./pages/Settings'))
const Billing = lazy(() => import('./pages/Billing'))
const CI = lazy(() => import('./pages/CI'))
const DeferredAction = lazy(() => import('./pages/DeferredAction'))
const ManagedAgentsHome = lazy(() => import('./managed-agents/Home'))
const ManagedComputerSecrets = lazy(
  () => import('./managed-agents/ComputerSecrets'),
)
const ManagedComputerConnect = lazy(
  () => import('./managed-agents/ComputerConnect'),
)
const RailLayout = lazy(() => import('./components/rail-layout'))
// The work app: its own full-screen surface, with its own navigation inside.
// TEMPORARY GATE (work 174, 4.2; owner Igor; removed by its pull request C):
// two trees on the one migrated store, src/surface (tracks; everyone by
// default) and src/surface-things (for a person whose pref `work.ui` is
// "things"). WorkUi picks one and lazy-loads only that. See src/work-ui.ts.
const ManagedAgentDetail = lazy(() => import('./managed-agents/Detail'))
const ManagedProjectDetail = lazy(() => import('./managed-agents/Project'))
const ManagedSessionDetail = lazy(() => import('./managed-agents/Session'))
const ManagedAgentConnections = lazy(
  () => import('./managed-agents/Connections'),
)
const ManagedProjectOnboarding = lazy(
  () => import('./managed-agents/ProjectOnboarding'),
)
const ManagedTemplateNew = lazy(() => import('./managed-agents/TemplateNew'))
const ManagedSecurityOnboarding = lazy(
  () => import('./managed-agents/security/SecurityOnboarding'),
)
const ManagedProjectSwarm = lazy(
  () => import('./managed-agents/security/ProjectSwarm'),
)
const ManagedProjectSwarms = lazy(
  () => import('./managed-agents/security/ProjectSwarms'),
)
const ModelAccessCallback = lazy(
  () => import('./managed-agents/ModelAccessCallback'),
)

function NewProject() {
  const [searchParams] = useSearchParams()
  const templatePath = templateDeployPathFromSearch(searchParams)
  if (templatePath) return <Navigate to={templatePath} replace />
  return <ManagedProjectOnboarding />
}

// `app.opencomputer.dev/?security=1` drops into the independent CVE Swarm
// onboarding path, and survives the login round-trip via returnTo; `?ci=1`
// does the same for CI's (work 168): GitHub and Max, no coding agent.
function HomeRoute() {
  const [searchParams] = useSearchParams()
  if (searchParams.get('security') === '1')
    return <Navigate to="/security" replace />
  if (searchParams.get('ci') === '1') return <Navigate to="/ci" replace />
  return <ManagedAgentsHome />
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
        {/* Template links are shareable: anonymous visitors see the template
            and its deploy form, and sign up when they actually deploy. */}
        <Route element={<PublicTemplateRoute />}>
          <Route path="template" element={<ManagedTemplateNew />} />
        </Route>
        <Route element={<ProtectedRoute />}>
          {/* No plan and no live trial: only setup's pay step, Billing and
              Settings open (169). */}
          <Route element={<PaywallGuard />}>
            {/* Landing is chosen before any shell, so the old sidebar never
              paints while auth or setup status is still unknown. */}
            <Route
              index
              element={
                <Suspense fallback={<WorkSkeleton />}>
                  <HomeRoute />
                </Suspense>
              }
            />
            <Route
              path="getting-started"
              element={
                <Suspense fallback={<WorkSkeleton />}>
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
            <Route element={<AppShell />}>
              <Route path="security" element={<ManagedSecurityOnboarding />} />
              {/* Projects keep the old shell for now: their pages lean on its
                sidebar and environment switcher. */}
              <Route
                path="projects/:projectId"
                element={<ManagedProjectDetail />}
              />
              <Route
                path="projects/:projectId/playground/:projectAgentId"
                element={<ManagedProjectDetail />}
              />
              <Route
                path="projects/:projectId/sessions/:sessionId"
                element={<ManagedSessionDetail />}
              />
              <Route
                path="projects/:projectId/swarm"
                element={<Navigate to="../swarms" replace />}
              />
              <Route
                path="projects/:projectId/swarms"
                element={<ManagedProjectSwarms />}
              />
              <Route
                path="projects/:projectId/:tab"
                element={<ManagedProjectDetail />}
              />
              <Route
                path="managed-agents/:agentId"
                element={<ManagedAgentDetail />}
              />
            </Route>
            <Route
              path="computer/work/*"
              element={
                <Suspense fallback={<WorkSkeleton />}>
                  <WorkUi />
                </Suspense>
              }
            />
            {/* The old session pages' links (opc prints them). */}
            <Route
              path="computer/sessions/*"
              element={<OldSessionRedirect />}
            />
            {/* Every other page opens in the same rail. */}
            <Route
              element={
                <Suspense fallback={<WorkSkeleton />}>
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
              <Route path="automations" element={<ManagedAgentsHome list />} />
              <Route
                path="model-access/callback"
                element={<ModelAccessCallback />}
              />
              <Route
                path="managed-agents/connections"
                element={<ManagedAgentConnections />}
              />
              <Route
                path="managed-agents/new"
                element={<Navigate to="/new" replace />}
              />
              <Route path="new" element={<NewProject />} />
              <Route path="api-keys" element={<APIKeys />} />
              <Route
                path="billing"
                element={SELFHOST ? <Navigate to="/" replace /> : <Billing />}
              />
              <Route
                path="ci"
                element={SELFHOST ? <Navigate to="/" replace /> : <CI />}
              />
              <Route path="settings" element={<Settings />} />
            </Route>
            {/* A swarm run is its own full-screen view: no app-shell sidebar, so
              the mission-control map and report get the whole width. */}
            <Route
              path="projects/:projectId/swarms/:runId"
              element={<ManagedProjectSwarm />}
            />
          </Route>
        </Route>
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </AuthProvider>
  )
}
