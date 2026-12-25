// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const computerApi = vi.hoisted(() => ({
  getComputer: vi.fn(),
  createComputer: vi.fn(),
  getComputerSessions: vi.fn(),
  startComputerSlackInstall: vi.fn(),
  unlinkComputerSlack: vi.fn(),
}))
vi.mock('./computer-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./computer-api')>()),
  ...computerApi,
}))
const projectsApi = vi.hoisted(() => ({
  getManagedProjects: vi.fn(),
  archiveManagedProject: vi.fn(),
  restoreManagedProject: vi.fn(),
  addManagedGitHubConnection: vi.fn(),
}))
vi.mock('./api', () => projectsApi)
const capture = vi.hoisted(() => vi.fn())
vi.mock('posthog-js', () => ({ default: { capture } }))
// Billing (the setup paywall, 169). Unset, it fails like a legacy org's 404:
// no plan to ask for, so no pay step.
const billingApi = vi.hoisted(() => ({
  getAutumnBilling: vi.fn(),
  getBillingPromo: vi.fn(),
  autumnSubscribeUsagePlan: vi.fn(),
}))
vi.mock('@/api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/api/client')>()),
  ...billingApi,
}))

const { default: ComputerPage } = await import('./Computer')
const { AuthContext } = await import('@/hooks/useAuth')
import type { AuthUser } from '@/hooks/useAuth'
const authWith = (
  computerEnabled: boolean,
  onboardingExperience?: AuthUser['onboardingExperience'],
) =>
  ({
    user: {
      id: 'u1',
      email: 'a@b.c',
      orgId: 'org_1',
      computerEnabled,
      onboardingExperience,
    },
    loading: false,
    error: null,
    switchOrg: async () => {},
    refreshUser: async () => {},
  }) as const
const { default: ProjectsHome } = await import('./Home')

const empty = {
  computer: null,
  slack: { installed: false },
  github: { connected: false, installations: [] },
  plan: 'free' as const,
}
const provisioning = {
  ...empty,
  computer: {
    state: 'provisioning' as const,
    connected: false,
    vcpus: 2,
    memoryGiB: 8,
    diskGiB: 128,
    lastError: null,
    createdAt: '2026-10-11T10:00:00.000Z',
    updatedAt: '2026-10-11T10:00:00.000Z',
  },
}

const onboarded = {
  ...provisioning,
  computer: {
    ...provisioning.computer,
    state: 'ready' as const,
    connected: true,
  },
  slack: { installed: true, teamId: 'T1', teamName: 'Acme' },
  github: {
    connected: true,
    installations: [{ id: '42', accountLogin: 'acme' }],
  },
}

async function settle(until: () => boolean, label: string) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (until()) return
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }
  throw new Error(`Timed out waiting for ${label}`)
}

function Location() {
  const location = useLocation()
  return (
    <output data-testid="location">
      {location.pathname + location.search}
    </output>
  )
}

describe('Computer page', () => {
  let container: HTMLDivElement
  let root: Root
  let client: QueryClient

  beforeEach(() => {
    ;(
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
    client = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    })
    for (const fn of [
      ...Object.values(computerApi),
      ...Object.values(projectsApi),
      ...Object.values(billingApi),
      capture,
    ]) {
      fn.mockReset()
    }
    billingApi.getAutumnBilling.mockRejectedValue(new Error('404'))
    billingApi.getBillingPromo.mockRejectedValue(new Error('404'))
    computerApi.getComputerSessions.mockResolvedValue([])
    localStorage.clear()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    act(() => root.unmount())
    client.clear()
    container.remove()
    document.body.replaceChildren()
  })

  function render(
    url: string,
    experience?: AuthUser['onboardingExperience'],
    computerEnabled = true,
  ) {
    act(() => {
      root.render(
        <AuthContext.Provider value={authWith(computerEnabled, experience)}>
          <QueryClientProvider client={client}>
            <MemoryRouter initialEntries={[url]}>
              <Routes>
                <Route index element={<ProjectsHome />} />
                <Route path="getting-started" element={<ProjectsHome />} />
                <Route path="automations" element={<ProjectsHome list />} />
                <Route path="computer" element={<ComputerPage />} />
                <Route path="computer/work/*" element={<div />} />
                <Route path="computer/work/new" element={<div />} />
                <Route path="computer/work/t/:id" element={<div />} />
              </Routes>
              <Location />
            </MemoryRouter>
          </QueryClientProvider>
        </AuthContext.Provider>,
      )
    })
  }

  const location = () =>
    container.querySelector('[data-testid="location"]')?.textContent

  it('does not create the computer on a visit: GitHub comes first', async () => {
    computerApi.getComputer.mockResolvedValue(empty)
    computerApi.createComputer.mockResolvedValue(provisioning)

    render('/computer')
    await settle(
      () => container.textContent?.includes('Set up your computer') === true,
      'setup',
    )

    expect(container.textContent).toContain('Step 1 of 2')
    // Before the first session or Slack there is no computer to report on,
    // and no pitch.
    expect(container.textContent).not.toContain('Not set up yet')
    expect(container.textContent).not.toContain('Setting up')
    expect(container.textContent).not.toContain('Lives in Slack')
    // One call to action, the current step's, and a way past it.
    const current = container.querySelector('li[aria-current="step"]')!
    expect(current.textContent).toContain('Connect GitHub')
    expect(
      [...container.querySelectorAll('button')].map((b) => b.textContent),
    ).toEqual(['Connect GitHub', 'Skip for now'])
    // The last step is named, not offered yet.
    expect(container.textContent).toContain('Give it its first task')
    expect(container.textContent).not.toContain('Start your first session')
    expect(container.querySelector('textarea')).toBeNull()
    // Projects are a side door.
    expect(container.querySelector('a[href="/new"]')?.textContent).toContain(
      'Set it up on OpenComputer infrastructure',
    )
    expect(container.querySelector('footer')?.textContent).toContain(
      'Building your own agent?',
    )
    expect(container.textContent).not.toMatch(/vCPU|GiB/)
    expect(container.textContent).not.toMatch(/azure|region|instance/i)

    // Nothing is created however long the page stays open.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    expect(computerApi.createComputer).not.toHaveBeenCalled()
  })

  it('starts the first task here, waiting while the computer comes to life', async () => {
    computerApi.getComputer.mockResolvedValue(onboarded)
    computerApi.getComputerSessions.mockResolvedValue([])
    // The first answer says the computer is starting; the second waits.
    let answer: (response: Response) => void = () => {}
    const answers = [
      Promise.resolve(
        Response.json(
          {
            error: {
              type: 'computer_unavailable',
              message: 'Your computer is starting.',
              retryAfterMs: 0,
            },
          },
          { status: 503 },
        ),
      ),
      new Promise<Response>((resolve) => {
        answer = resolve
      }),
    ]
    const starts: (RequestInit | undefined)[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) => {
      if (url !== '/api/managed-agents/computer/sessions') {
        return Promise.resolve(Response.json({}, { status: 404 }))
      }
      starts.push(init)
      return answers[starts.length - 1]
    })

    render('/computer')
    await settle(
      () => container.textContent?.includes('Step 2 of 2') === true,
      'start step',
    )
    const web = [...container.querySelectorAll('button')].find((button) =>
      button.textContent?.startsWith('Prefer to start on the web?'),
    )!
    act(() => web.click())
    const field = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="First task"]',
    )!
    const start = () =>
      [...container.querySelectorAll('button')].find(
        (button) => button.textContent === 'Start',
      )!
    expect(start().disabled).toBe(true)
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      )!.set!.call(field, '  Why is checkout flaky?  ')
      field.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(start().disabled).toBe(false)
    act(() => start().click())

    await settle(() => starts.length === 2, 'retried start')
    await settle(
      () => container.textContent?.includes('Starting your computer.') === true,
      'starting the computer',
    )
    for (const init of starts) {
      expect(init?.method).toBe('POST')
      expect(JSON.parse(init?.body as string)).toEqual({
        input: 'Why is checkout flaky?',
      })
    }

    answer(
      Response.json({
        session: {
          id: 'ses_1',
          title: null,
          status: 'starting',
          archived: false,
          owner: null,
          origin: { type: 'api' },
          settings: { model: null, effort: null, mode: null },
          activeTurnId: null,
          asks: [],
          lastText: null,
          lastSeq: 0,
          createdAt: '2026-11-18T10:00:00.000Z',
          lastActiveAt: null,
        },
      }),
    )
    await settle(
      () => location() === '/computer/work/t/ses_1',
      'the new session',
    )
    expect(computerApi.createComputer).not.toHaveBeenCalled()
  })

  describe('the setup paywall (169)', () => {
    const billing = (over: Record<string, unknown> = {}) => ({
      creditsRemainingCents: 0,
      creditBreakdown: {
        available: true,
        planRemainingCents: 0,
        topupRemainingCents: 0,
        otherRemainingCents: 0,
        planResetsAt: null,
      },
      concurrencyPlan: 'base',
      usagePlan: 'base',
      isHalted: false,
      haltReason: null,
      trialStartedAt: null,
      trialEndsAt: null,
      hasToppedUp: false,
      hasPaidSubscription: false,
      autoTopup: null,
      ...over,
    })
    const firstMonth = {
      id: 'max_first_month',
      active: true,
      endsAt: null,
      earlyCap: 0,
      earlyLeft: 0,
      plans: {
        max: {
          price: 20,
          minutes: 25_000,
          normalPrice: 200,
          normalMinutes: 25_000,
        },
      },
      eligible: true,
      claim: null,
    }
    const button = (text: string) =>
      [...container.querySelectorAll('button')].find((b) =>
        b.textContent?.includes(text),
      )

    beforeEach(() => {
      billingApi.getBillingPromo.mockResolvedValue(firstMonth)
    })

    it('stops a new unpaid org at the plan, after GitHub, with no way past it', async () => {
      // As signup leaves it: halted with no plan (169).
      billingApi.getAutumnBilling.mockResolvedValue(
        billing({ isHalted: true, haltReason: 'no_plan' }),
      )
      billingApi.autumnSubscribeUsagePlan.mockReturnValue(new Promise(() => {}))
      projectsApi.getManagedProjects.mockResolvedValue([])
      computerApi.getComputer.mockResolvedValue(empty)
      localStorage.setItem('computer.setup.githubSkipped', '1')

      render('/')
      await settle(
        () => container.textContent?.includes('the first month') === true,
        'pay step',
      )
      expect(location()).toBe('/')
      expect(container.textContent).toContain('Step 2 of 3')
      expect(container.textContent).toContain('Subscribe to Max')
      expect(container.textContent).toContain(
        '$20the first month, then $200/mo',
      )
      expect(container.textContent).toContain('25,000 min of work a month')
      // No skipping it, and no first session before it.
      expect(button('Skip')).toBeUndefined()
      expect(container.textContent).not.toContain('Start your first session')
      expect(capture).toHaveBeenCalledWith('computer.setup.step_shown', {
        step: 'pay',
      })

      act(() => button('Subscribe to Max')!.click())
      await settle(
        () => billingApi.autumnSubscribeUsagePlan.mock.calls.length === 1,
        'checkout',
      )
      expect(billingApi.autumnSubscribeUsagePlan).toHaveBeenCalledWith(
        'max',
        'setup',
      )
    })

    it("moves on from Stripe's return once the plan is in", async () => {
      billingApi.getAutumnBilling.mockResolvedValue(billing())
      projectsApi.getManagedProjects.mockResolvedValue([])
      computerApi.getComputer.mockResolvedValue(empty)
      localStorage.setItem('computer.setup.githubSkipped', '1')

      render('/?usage-plan=max&promo=max_first_month')
      await settle(
        () => container.textContent?.includes('Activating Max') === true,
        'activating',
      )
      expect(location()).toBe('/?usage-plan=max&promo=max_first_month')

      billingApi.getAutumnBilling.mockResolvedValue(
        billing({ usagePlan: 'max', hasPaidSubscription: true }),
      )
      await act(async () => {
        await client.invalidateQueries({ queryKey: ['autumn-billing'] })
      })
      await settle(
        () =>
          container.textContent?.includes('Start your first session') === true,
        'start step',
      )
      expect(location()).toBe('/')
      expect(container.textContent).toContain('Step 3 of 3')
      expect(container.textContent).toContain('Max · 25,000 min a month')
      expect(capture).toHaveBeenCalledWith(
        'plan_activated',
        expect.objectContaining({ plan: 'max' }),
      )
    })
  })
})
