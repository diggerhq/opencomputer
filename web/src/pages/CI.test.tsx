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

const text = () => container.textContent ?? ''
const button = (label: string) =>
  [...container.querySelectorAll('button')].find((b) => b.textContent === label)
const link = (label: string) =>
  [...container.querySelectorAll('a')].find((a) => a.textContent === label)

describe('CI page', () => {
  it('explains the feature and the upgrade off Max, without CI calls', async () => {
    client.getAutumnBilling.mockResolvedValue(billing('pro'))
    client.autumnSubscribeUsagePlan.mockReturnValue(new Promise(() => {}))
    await render()
    expect(text()).toContain('Your CI, on your computer')
    // GitHub is in (acme), so the second step's checkout opens, from CI.
    expect(text()).toContain('acme')
    const subscribe = button('Upgrade to Max ($200/mo)')
    expect(subscribe?.disabled).toBe(false)
    act(() => subscribe?.click())
    await flush()
    expect(client.autumnSubscribeUsagePlan).toHaveBeenCalledWith('max', 'ci')
    expect(ci.getCiSettings).not.toHaveBeenCalled()
    expect(ci.getCiStatus).not.toHaveBeenCalled()
    expect(capture).toHaveBeenCalledWith(
      'upsell_shown',
      expect.objectContaining({ surface: 'ci_page', plan: 'max' }),
    )
  })

  it('quotes the Max first month to an org that has never paid', async () => {
    client.getAutumnBilling.mockResolvedValue(billing('trial'))
    client.getBillingPromo.mockResolvedValue({
      id: 'max_first_month',
      active: true,
      endsAt: null,
      earlyCap: 0,
      earlyLeft: 0,
      plans: {
        max: {
          price: 20,
          minutes: 25000,
          normalPrice: 200,
          normalMinutes: 25000,
        },
      },
      eligible: true,
      claim: null,
    })
    await render()
    expect(
      button('Upgrade to Max — $20 the first month, then $200/mo'),
    ).toBeDefined()
  })

  it('asks for a GitHub organization before Max', async () => {
    client.getAutumnBilling.mockResolvedValue(billing('trial'))
    work.getRepositoryInstallations.mockResolvedValue([
      { ...repos[0], accountLogin: 'igor', accountType: 'User' },
    ])
    await render()
    expect(button('Connect GitHub')).toBeDefined()
    expect(button('Upgrade to Max ($200/mo)')?.disabled).toBe(true)
  })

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

  it('waits for Max to show, back from checkout', async () => {
    client.getAutumnBilling.mockResolvedValue(billing('trial'))
    await render('/ci?usage-plan=max')
    expect(text()).toContain('Activating Max')
    expect(ci.putCiSettings).not.toHaveBeenCalled()
  })

  it('saves the whole settings object when a tick changes', async () => {
    await render()
    const overflow = container.querySelector<HTMLButtonElement>('#ci-overflow')
    expect(overflow?.getAttribute('aria-checked')).toBe('true')
    expect(text()).toContain(
      'a job waits up to 10 minutes for a slot, then fails',
    )
    act(() => overflow?.click())
    await flush()
    expect(ci.putCiSettings.mock.calls[0]?.[0]).toEqual({
      enabled: true,
      overflow: false,
      overflowCapUsd: 50,
    })
  })

  it('shows the slots, the queue and the overflow spent against the cap', async () => {
    await render()
    expect(
      container.querySelector('[aria-label="2 of 8 slots busy, 4 guaranteed"]'),
    ).not.toBeNull()
    expect(text()).toContain('1 queued')
    expect(text()).toContain('$2.21 of $50 cap')
  })

  it('nudges to auto top-up while overflow is on and it is off', async () => {
    client.getAutumnBilling.mockResolvedValue(billing('max', false))
    await render()
    expect(text()).toContain('Turn on auto top-up')
  })

  it('links to approve the runner permission when it is missing', async () => {
    ci.getCiStatus.mockResolvedValue(
      status({ github: { installations: [installation('missing')] } }),
    )
    await render()
    expect(link('Approve on GitHub')?.getAttribute('href')).toContain(
      '/permissions/update',
    )
  })

  it('shows why a job failed, with the fix', async () => {
    ci.getCiStatus.mockResolvedValue(
      status({
        jobs: [
          {
            id: '9',
            repository: 'acme/app',
            workflow: 'CI',
            job: 'e2e',
            label: 'opencomputer',
            ranOn: null,
            status: 'failed',
            reason: 'cap_reached',
            message: null,
            minutes: null,
            url: null,
            at: new Date().toISOString(),
          },
        ],
      }),
    )
    await render()
    expect(text()).toContain(
      "Your computer was busy for 10 minutes and overflow reached this month's cap",
    )
    expect(container.querySelector('[role="alert"]')).not.toBeNull()
    expect(link('Raise the cap')?.getAttribute('href')).toBe('#overflow')
  })

  it('shows a prompt to copy and the repositories that can run CI', async () => {
    await render()
    expect(text()).toContain('1 repository connected')
    expect(text()).toContain(
      "Switch this repository's GitHub Actions workflows",
    )
    expect(button('Copy')).toBeDefined()
  })

  it('counts every connected repository from the first page', async () => {
    work.getRepositoryInstallations.mockResolvedValue([
      { ...repos[0], totalCount: 314 },
    ])
    await render()
    expect(text()).toContain('314 repositories connected')
  })

  it('keeps the CI switch off until it is turned on', async () => {
    ci.getCiSettings.mockResolvedValue(null)
    await render()
    const enabled = container.querySelector('#ci-enabled')
    expect(enabled?.getAttribute('aria-checked')).toBe('false')
  })

  it('reads a 404 status as no CI data yet, not an error', async () => {
    ci.getCiStatus.mockRejectedValue(new ApiError('Not found', 404))
    await render()
    expect(text()).toContain(
      'Live status shows here once CI runs its first job.',
    )
    expect(text()).not.toContain("Couldn't load")
    // The connected installations still show, from the repositories.
    expect(text()).toContain('acmeConnected')
    expect(link('Approve on GitHub')).toBeUndefined()
  })
})
