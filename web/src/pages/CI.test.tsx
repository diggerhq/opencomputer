// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@/api/errors'
import { AuthContext, type AuthContextValue } from '@/hooks/useAuth'

const capture = vi.hoisted(() => vi.fn())
vi.mock('posthog-js', () => ({ default: { capture } }))

const client = vi.hoisted(() => ({
  getAutumnBilling: vi.fn(),
  getBillingPromo: vi.fn(),
  autumnSubscribeUsagePlan: vi.fn(),
}))
vi.mock('@/api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/api/client')>()),
  ...client,
}))
const ci = vi.hoisted(() => ({
  getCiSettings: vi.fn(),
  putCiSettings: vi.fn(),
  getCiStatus: vi.fn(),
}))
vi.mock('@/managed-agents/ci-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/managed-agents/ci-api')>()),
  ...ci,
}))
const work = vi.hoisted(() => ({ getRepositoryInstallations: vi.fn() }))
vi.mock('@/managed-agents/work/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/managed-agents/work/api')>()),
  ...work,
}))

const { default: CI } = await import('./CI')

const billing = (usagePlan: string, autoTopup = true) => ({
  creditsRemainingCents: 2000,
  creditBreakdown: {
    available: true,
    planRemainingCents: 0,
    topupRemainingCents: 2000,
    otherRemainingCents: 0,
    planResetsAt: null,
  },
  concurrencyPlan: usagePlan,
  usagePlan,
  isHalted: false,
  hasToppedUp: true,
  hasPaidSubscription: usagePlan !== 'trial',
  autoTopup: {
    enabled: autoTopup,
    threshold: 500,
    quantity: 2000,
    budget: null,
  },
})

const installation = (runners = 'granted') => ({
  id: '1',
  accountLogin: 'acme',
  accountType: 'Organization',
  runners,
  approveUrl:
    runners === 'missing'
      ? 'https://github.com/organizations/acme/settings/installations/1/permissions/update'
      : null,
})

const status = (over: Record<string, unknown> = {}) => ({
  github: { installations: [installation()] },
  slots: { guaranteed: 4, burst: 8, busy: 2 },
  queued: 1,
  usage: {
    since: '2026-12-01T00:00:00Z',
    overflowMinutes: 1840,
    overflowCents: 220.8,
  },
  jobs: [],
  ...over,
})

const repos = [
  {
    id: '1',
    accountLogin: 'acme',
    accountType: 'Organization',
    settingsUrl: null,
    repositories: [
      {
        id: '11',
        owner: 'acme',
        name: 'app',
        private: true,
        defaultBranch: 'main',
        pushedAt: null,
      },
    ],
  },
]

const auth: AuthContextValue = {
  user: {
    id: 'usr_1',
    email: 'igor@digger.dev',
    orgId: 'org_1',
    computerEnabled: true,
    capabilities: {
      signOut: true,
      manageMembers: true,
      switchOrganizations: true,
    },
  },
  loading: false,
  error: null,
  switchOrg: async () => {},
  refreshUser: async () => {},
}

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  ;(
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  client.getAutumnBilling.mockResolvedValue(billing('max'))
  client.getBillingPromo.mockRejectedValue(new ApiError('Not found', 404))
  ci.getCiSettings.mockResolvedValue({
    enabled: true,
    overflow: true,
    overflowCapUsd: 50,
  })
  ci.putCiSettings.mockImplementation((next: unknown) => Promise.resolve(next))
  ci.getCiStatus.mockResolvedValue(status())
  work.getRepositoryInstallations.mockResolvedValue(repos)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  document.body.innerHTML = ''
  vi.clearAllMocks()
})

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

async function render(path = '/ci') {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  act(() => {
    root.render(
      <AuthContext.Provider value={auth}>
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={[path]}>
            <Routes>
              <Route path="/ci" element={<CI />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>
      </AuthContext.Provider>,
    )
  })
  for (let i = 0; i < 20; i++) await flush()
}

describe('CI page', () => {

  it('turns CI on once, back from the CI checkout', async () => {
    ci.getCiSettings.mockResolvedValue({
      enabled: false,
      overflow: true,
      overflowCapUsd: 50,
    })
    await render('/ci?usage-plan=max&promo=max_first_month')
    expect(ci.putCiSettings).toHaveBeenCalledTimes(1)
    expect(ci.putCiSettings.mock.calls[0][0]).toEqual({
      enabled: true,
      overflow: true,
      overflowCapUsd: 50,
    })
    expect(
      container
        .querySelector<HTMLButtonElement>('#ci-enabled')
        ?.getAttribute('aria-checked'),
    ).toBe('true')
  })
})
