// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@/api/errors'

const client = vi.hoisted(() => ({
  getBilling: vi.fn(),
  getAutumnBilling: vi.fn(),
  getBillingPromo: vi.fn(),
  getAgentSessionUsage: vi.fn(),
  autumnSubscribeUsagePlan: vi.fn(),
}))
vi.mock('@/api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/api/client')>()),
  ...client,
}))
vi.mock('posthog-js', () => ({ default: { capture: vi.fn() } }))

const { default: Billing } = await import('./Billing')

const trial = {
  creditsRemainingCents: 1_000,
  creditBreakdown: {
    available: true,
    planRemainingCents: 1_000,
    topupRemainingCents: 0,
    otherRemainingCents: 0,
    planResetsAt: null,
  },
  concurrencyPlan: 'base',
  usagePlan: 'trial',
  isHalted: false,
  haltReason: null,
  warning: null,
  trialEndsAt: '2026-11-30T00:00:00Z',
  workMinutes: { granted: 600, remaining: 412, resetsAt: null },
  periodEndsAt: null,
  scheduledChange: null,
  hasToppedUp: false,
  hasPaidSubscription: false,
  autoTopup: null,
}

const offer = {
  id: 'max_first_month',
  active: true,
  endsAt: null,
  earlyCap: 0,
  earlyLeft: 0,
  plans: {
    max: { price: 20, minutes: 25000, normalPrice: 200, normalMinutes: 25000 },
  },
  eligible: true,
  claim: null,
}

const bfcm = {
  id: 'bfcm2026',
  active: false,
  endsAt: '2026-12-01T07:59:00Z',
  earlyCap: 50,
  earlyLeft: 0,
  plans: {
    pro: { price: 10, minutes: 4000, normalPrice: 20, normalMinutes: 2000 },
    max: { price: 100, minutes: 50000, normalPrice: 200, normalMinutes: 25000 },
  },
  eligible: false,
  claim: { plan: 'pro', months: 12, endsAt: '2099-11-27T00:00:00Z' },
}

const onPlan = (usagePlan: 'pro' | 'max') => ({
  ...trial,
  usagePlan,
  hasPaidSubscription: true,
  trialEndsAt: null,
  periodEndsAt: '2026-12-27T00:00:00Z',
  workMinutes: {
    granted: usagePlan === 'pro' ? 2000 : 25000,
    remaining: 1900,
    resetsAt: null,
  },
})

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  ;(
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  client.getBilling.mockResolvedValue({
    plan: 'free',
    billingProvider: 'autumn',
    stripeCreditCents: 0,
    hasPaymentMethod: false,
    freeCreditsRemainingCents: 0,
  })
  client.getAutumnBilling.mockResolvedValue(trial)
  client.getAgentSessionUsage.mockResolvedValue({ sessions: [] })
  client.autumnSubscribeUsagePlan.mockResolvedValue({ url: null })
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  document.body.innerHTML = ''
  vi.clearAllMocks()
})

async function render(path = '/billing') {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  act(() => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={[path]}>
          <Billing />
        </MemoryRouter>
      </QueryClientProvider>,
    )
  })
  for (let i = 0; i < 20; i++) await flush()
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

const button = (text: string) =>
  [...document.body.querySelectorAll('button')].find(
    (b) => b.textContent === text,
  )
const plans = () => container.querySelector('#plans')!.textContent

const planNames = () =>
  [...container.querySelectorAll('#plans .font-medium')]
    .map((el) => el.textContent)
    .filter((t) => t === 'Trial' || t === 'Pro' || t === 'Max')

describe('billing page: Max only', () => {
  it('sells a trial org Max at $20 the first month, then $200/mo', async () => {
    client.getBillingPromo.mockResolvedValue(offer)
    await render()
    expect(planNames()).toEqual(['Trial', 'Max'])
    expect(plans()).toContain('$20 the first month')
    expect(plans()).toContain('Then $200/mo')
    expect(plans()).not.toContain('Black Friday')
    act(() => button('Upgrade to Max')!.click())
    await flush()
    expect(document.body.textContent).toContain(
      'You pay $20 today for the first month, then $200/mo.',
    )
    act(() => button('Max — $20 today, then $200/mo')!.click())
    await flush()
    // The edge applies the first month on its own; the page sends no promo.
    expect(client.autumnSubscribeUsagePlan).toHaveBeenCalledWith(
      'max',
      'billing_page',
    )
  })

  it('opens the Max checkout from an old Pro link', async () => {
    client.getBillingPromo.mockResolvedValue(offer)
    await render('/billing?plan=pro&from=signup')
    act(() => button('Max — $20 today, then $200/mo')!.click())
    await flush()
    expect(client.autumnSubscribeUsagePlan).toHaveBeenCalledWith(
      'max',
      'signup',
    )
  })

  it('quotes $200/mo to an org that has paid before', async () => {
    client.getBillingPromo.mockResolvedValue({ ...offer, eligible: false })
    await render()
    expect(plans()).toContain('$200/mo')
    expect(plans()).not.toContain('first month')
    act(() => button('Upgrade to Max')!.click())
    await flush()
    act(() => button('Max — $200/mo')!.click())
    await flush()
    expect(client.autumnSubscribeUsagePlan).toHaveBeenCalledWith(
      'max',
      'billing_page',
    )
  })

  it('shows normal pricing when the endpoint fails', async () => {
    client.getBillingPromo.mockRejectedValue(new ApiError('Not found', 404))
    await render()
    expect(container.querySelectorAll('#plans s')).toHaveLength(0)
    expect(plans()).toContain('$200/mo')
    expect(button('Upgrade to Max')).toBeDefined()
  })

  it('lists Pro only for an org on it, as its plan, with Max above it', async () => {
    client.getAutumnBilling.mockResolvedValue(onPlan('pro'))
    client.getBillingPromo.mockResolvedValue({ ...offer, eligible: false })
    await render()
    expect(planNames()).toEqual(['Pro', 'Max'])
    expect(button('Cancel plan')).toBeDefined()
    expect(button('Upgrade to Max')).toBeDefined()
  })

  it('offers a Max org no switch to Pro', async () => {
    client.getAutumnBilling.mockResolvedValue(onPlan('max'))
    client.getBillingPromo.mockResolvedValue({ ...offer, eligible: false })
    await render()
    expect(planNames()).toEqual(['Max'])
    expect(button('Switch to Pro')).toBeUndefined()
  })

  it('shows a running first month on Max', async () => {
    client.getAutumnBilling.mockResolvedValue(onPlan('max'))
    client.getBillingPromo.mockResolvedValue({
      ...offer,
      eligible: false,
      claim: { plan: 'max', months: 1, endsAt: '2099-01-12T00:00:00Z' },
    })
    await render()
    expect(container.textContent).toContain('First month of Max at $20')
    expect(container.textContent).toContain('Max renews at $200/mo on')
  })

  it('keeps showing a Black Friday claim and its locked price', async () => {
    client.getAutumnBilling.mockResolvedValue({
      ...onPlan('pro'),
      workMinutes: { granted: 4000, remaining: 3900, resetsAt: null },
    })
    client.getBillingPromo.mockResolvedValue(bfcm)
    await render()
    expect(container.textContent).toContain('Black Friday deal claimed')
    expect(container.textContent).toContain('locked for 12 months')
    const struck = [...container.querySelectorAll('#plans s')].map(
      (s) => s.textContent,
    )
    expect(struck).toEqual(['$20', '2,000 min'])
    expect(plans()).toContain('$10/mo')
    expect(plans()).toContain('$200/mo')
  })
})
