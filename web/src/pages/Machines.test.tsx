// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@/api/errors'
import { AuthContext, type AuthContextValue } from '@/hooks/useAuth'

const client = vi.hoisted(() => ({ getAutumnBilling: vi.fn() }))
vi.mock('@/api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/api/client')>()),
  ...client,
}))
const api = vi.hoisted(() => ({
  getMachines: vi.fn(),
  putMachinesSettings: vi.fn(),
  previewAlwaysOn: vi.fn(),
}))
vi.mock('@/managed-agents/machines-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/managed-agents/machines-api')>()),
  ...api,
}))

const { default: Machines } = await import('./Machines')
const { alwaysOnConfirmText } = await import('@/managed-agents/machines-api')

const billing = (creditsRemainingCents: number) => ({
  creditsRemainingCents,
  concurrencyPlan: 'max',
  usagePlan: 'max',
  isHalted: false,
  hasToppedUp: true,
  hasPaidSubscription: true,
  autoTopup: { enabled: false, threshold: 500, quantity: 2000, budget: null },
})

const machine = (
  n: number,
  kind: string,
  state: string,
  threads: number,
  minutes = 0,
  spentUsd = 0,
) => ({
  id: n === 1 ? 'org_1' : `mc_${n}`,
  n,
  kind,
  state,
  threads,
  minutes,
  spentUsd,
})

const status = () => ({
  machines: [
    machine(1, 'main', 'awake', 6),
    machine(2, 'alwaysOn', 'awake', 5),
    machine(3, 'burst', 'waking', 0, 120, 3.6),
    machine(4, 'burst', 'asleep', 0),
    machine(5, 'unused', 'asleep', 0),
  ],
  usage: {
    since: '2027-01-01T00:00:00.000Z',
    minutes: 120,
    spentUsd: 3.6,
    capUsd: 50,
  },
  settings: { alwaysOn: 1, burst: 2, capUsd: 50 },
  prices: { alwaysOnMonthlyUsd: 600, burstMinuteUsd: 0.03 },
})

const auth: AuthContextValue = {
  user: {
    id: 'usr_1',
    email: 'admin@example.com',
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
  client.getAutumnBilling.mockResolvedValue(billing(2000))
  api.getMachines.mockResolvedValue(status())
  api.putMachinesSettings.mockImplementation((next: unknown) =>
    Promise.resolve(next),
  )
  api.previewAlwaysOn.mockImplementation((count: number) =>
    Promise.resolve({
      count,
      paid: 1,
      nowUsd: (count - 1) * 533.88,
      monthlyUsd: count * 600,
      renewsAt: '2027-01-29T02:32:45.000Z',
    }),
  )
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  document.body.innerHTML = ''
  vi.clearAllMocks()
})

async function flush() {
  for (let i = 0; i < 20; i++)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
}

async function render() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  act(() => {
    root.render(
      <AuthContext.Provider value={auth}>
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={['/machines']}>
            <Routes>
              <Route path="/machines" element={<Machines />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>
      </AuthContext.Provider>,
    )
  })
  await flush()
}

function type(input: HTMLInputElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

// The confirm step is a dialog, portaled to the body.
const button = (text: string) =>
  [...document.body.querySelectorAll('button')].find(
    (b) => b.textContent?.trim() === text,
  )!

describe('Machines page (work 224)', () => {
  it('shows the KPIs and each machine with its kind and state, not burst slots above the limit', async () => {
    await render()
    const text = container.textContent ?? ''
    expect(text).toContain('Machines awake2 of 4')
    expect(text).toContain('Threads running11')
    expect(text).toContain('Burst minutes this month120')
    expect(text).toContain('$3.60 of $50')
    expect(text).toContain('Machine 3')
    expect(text).not.toContain('Machine 5')
    expect(text).toContain('Always on')
    expect(text).toContain('Waking')
    expect(text).toContain('120 min · $3.60')
    expect(text).toContain('$600 a month each')
    expect(text).toContain('$0.03 per machine-minute')
  })

  it('saves the whole settings object when the burst limit changes', async () => {
    await render()
    act(() => button('4').click())
    await flush()
    expect(api.putMachinesSettings.mock.calls[0][0]).toEqual({
      alwaysOn: 1,
      burst: 4,
      capUsd: 50,
    })
  })

  it('says why billing refused a new always-on count', async () => {
    api.putMachinesSettings.mockRejectedValue(
      new ApiError(
        'Add a card on the billing page to buy always-on machines.',
        402,
        'payment_required',
        { reason: 'no_payment_method' },
      ),
    )
    await render()
    type(container.querySelector<HTMLInputElement>('#machines-always-on')!, '3')
    act(() => button('Save').click())
    await flush()
    act(() => button('Pay $1,067.76').click())
    await flush()
    expect(api.putMachinesSettings.mock.calls[0][0]).toEqual({
      alwaysOn: 3,
      burst: 2,
      capUsd: 50,
    })
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Add a card',
    )
  })

  it('shows what an always-on change charges, and buys nothing until confirmed', async () => {
    await render()
    type(container.querySelector<HTMLInputElement>('#machines-always-on')!, '2')
    act(() => button('Save').click())
    await flush()
    expect(api.previewAlwaysOn.mock.calls[0][0]).toBe(2)
    expect(api.putMachinesSettings).not.toHaveBeenCalled()
    const dialog = document.body.querySelector('[role="alertdialog"]')
    expect(dialog?.textContent).toContain('Buy an always-on machine?')
    expect(dialog?.textContent).toContain(
      '$533.88 will be charged to your card now, for the rest of this period (to Jan 29). From Jan 29, $1,200 a month for 2 machines.',
    )
    act(() => button('Cancel').click())
    await flush()
    expect(api.putMachinesSettings).not.toHaveBeenCalled()
    act(() => button('Save').click())
    await flush()
    act(() => button('Pay $533.88').click())
    await flush()
    expect(api.putMachinesSettings.mock.calls[0][0]).toEqual({
      alwaysOn: 2,
      burst: 2,
      capUsd: 50,
    })
    expect(document.body.querySelector('[role="alertdialog"]')).toBeNull()
  })

  it('says a lower count is credited and 0 runs to the end of the period', () => {
    const renewsAt = '2027-01-29T02:32:45.000Z'
    expect(
      alwaysOnConfirmText({
        count: 1,
        paid: 2,
        nowUsd: -533.88,
        monthlyUsd: 600,
        renewsAt,
      }),
    ).toEqual({
      title: 'Go down to 1 always-on machine?',
      description:
        '$533.88 will be credited for the rest of this period (to Jan 29). From Jan 29, $600 a month for 1 machine.',
      confirmLabel: 'Confirm',
    })
    expect(
      alwaysOnConfirmText({
        count: 0,
        paid: 1,
        nowUsd: 0,
        monthlyUsd: 0,
        renewsAt,
      }).description,
    ).toBe(
      'Nothing is charged or credited now: what you paid covers until Jan 29, and nothing is charged after that.',
    )
  })

  it('warns that burst machines will not wake without credits', async () => {
    client.getAutumnBilling.mockResolvedValue(billing(0))
    await render()
    expect(container.textContent).toContain(
      "You have no credits, so burst machines won't wake.",
    )
  })
})
