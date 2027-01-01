// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import {
  QueryClient,
  QueryClientProvider,
  focusManager,
} from '@tanstack/react-query'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ComputerAgent } from './computer-api'

const computerApi = vi.hoisted(() => ({
  getComputer: vi.fn(),
  createComputer: vi.fn(),
  getComputerSessions: vi.fn(),
  startComputerSlackInstall: vi.fn(),
  unlinkComputerSlack: vi.fn(),
  connectClaudeSubscription: vi.fn(),
  disconnectClaudeSubscription: vi.fn(),
  resumeClaudeSubscription: vi.fn(),
  setAgentChoice: vi.fn(),
  createConnectCode: vi.fn(),
  disconnectCodexSubscription: vi.fn(),
}))
vi.mock('./computer-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./computer-api')>()),
  ...computerApi,
}))
vi.mock('./api', () => ({
  addManagedGitHubConnection: vi.fn(),
  claimManagedAgentChannelIdentity: vi.fn(),
  disconnectManagedAgentConnection: vi.fn(),
  displayManagedAgentName: (agent: { id: string }) => agent.id,
  getManagedAgentConnections: vi.fn(() => Promise.resolve([])),
  getManagedAgents: vi.fn(() => Promise.resolve([])),
  getManagedGitHubConnections: vi.fn(() =>
    Promise.resolve({ connections: [] }),
  ),
  linkManagedAgentConnection: vi.fn(),
}))
const handoffApi = vi.hoisted(() => ({
  sendDesktopLink: vi.fn(() => Promise.resolve({ sent: true })),
  reportAgentConnected: vi.fn(() => Promise.resolve(new Response(null))),
}))
vi.mock('@/api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/api/client')>()),
  ...handoffApi,
}))
const capture = vi.hoisted(() => vi.fn())
vi.mock('posthog-js', () => ({ default: { capture } }))
const notify = vi.hoisted(() => ({
  notifySuccess: vi.fn(),
  notifyError: vi.fn(),
}))
vi.mock('@/lib/errors', () => notify)

const { default: ComputerPage } = await import('./Computer')
const { default: ConnectionsPage } = await import('./Connections')
const { AuthContext } = await import('@/hooks/useAuth')
// Subscriptions are managed on Connections (work 083).
const CONNECTIONS = '/managed-agents/connections'
const auth = {
  user: {
    id: 'u1',
    email: 'a@b.c',
    orgId: 'org_1',
    computerEnabled: true,
  },
} as never

const TOKEN = `sk-ant-oat01-${'a'.repeat(40)}`
const CODE = 'oc_7KQM2XP94HTRWN3F'
const CODE_2 = 'oc_0J5V8D1ZGB6CY4AE'
const inTenMinutes = () => new Date(Date.now() + 10 * 60_000).toISOString()
const fresh: ComputerAgent = {
  choice: null,
  linked: false,
  subscription: null,
  managedModel: 'Claude Opus 5.5',
}
const subscription = (
  health: NonNullable<ComputerAgent['subscription']>['health'],
) => ({ provider: 'claude' as const, health, setAt: '2026-10-22T10:00:00Z' })
const empty = {
  computer: null,
  slack: { installed: false },
  github: { connected: false, installations: [] },
  plan: 'free' as const,
}
const session = {
  key: 'C1:1.1',
  title: 'A task',
  channelId: 'C1',
  threadTs: '1.1',
  ownerSlackUserId: 'U1',
  status: 'idle' as const,
  updatedAt: new Date().toISOString(),
  slackUrl: 'https://acme.slack.com/archives/C1/p11',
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

describe('choosing the coding agent', () => {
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
    for (const fn of Object.values(computerApi)) fn.mockReset()
    capture.mockReset()
    notify.notifySuccess.mockReset()
    computerApi.getComputerSessions.mockResolvedValue([])
    computerApi.createConnectCode.mockResolvedValue({
      code: CODE,
      expiresAt: inTenMinutes(),
    })
    // Choosing a card persists. Echo the agent already on screen so the
    // page does not lose the step or the harnesses that test set up.
    computerApi.setAgentChoice.mockImplementation(
      (choice: ComputerAgent['choice']) => {
        const data = client.getQueryData<{ agent?: ComputerAgent }>([
          'managed-computer',
        ])
        return Promise.resolve({ ...(data?.agent ?? fresh), choice })
      },
    )
    window.localStorage.clear()
  })

  afterEach(() => {
    vi.useRealTimers()
    act(() => root.unmount())
    client.clear()
    container.remove()
    document.body.replaceChildren()
  })

  const text = () => document.body.textContent ?? ''
  const field = () =>
    container.querySelector<HTMLInputElement>('input[type="password"]')!
  const button = (label: string) =>
    [...document.body.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === label,
    )

  async function show(status: object, until: string, path = '/computer') {
    computerApi.getComputer.mockResolvedValue(status)
    if ('slack' in status && (status.slack as { installed: boolean }).installed)
      computerApi.getComputerSessions.mockResolvedValue([session])
    act(() => {
      root.render(
        <QueryClientProvider client={client}>
          <AuthContext.Provider value={path === CONNECTIONS ? auth : null}>
            <MemoryRouter initialEntries={[path]}>
              <Routes>
                <Route path="computer" element={<ComputerPage />} />
                <Route
                  path="managed-agents/connections"
                  element={<ConnectionsPage />}
                />
              </Routes>
            </MemoryRouter>
          </AuthContext.Provider>
        </QueryClientProvider>,
      )
    })
    await settle(() => text().includes(until), until)
  }

  it('shows personal Codex priority and starts a named ChatGPT login', async () => {
    const codex = {
      provider: 'codex',
      health: 'limited',
      setAt: '2026-10-22T10:00:00Z',
      plans: [
        { id: 'initial', label: 'Home', health: 'limited', active: false },
        { id: 'second', label: 'Work', health: 'ok', active: true },
      ],
    }
    const agent = {
      ...fresh,
      choice: 'codex',
      harnesses: ['claude', 'codex'],
      subscription: codex,
      subscriptions: { claude: null, codex },
    }
    await show({ ...empty, agent }, 'Plan priority', CONNECTIONS)
    expect(text()).toContain('Codex uses the first available plan')
    expect(text()).toContain('Work')
    expect(text()).toContain('In use')
    act(() => button('Add plan')!.click())
    expect(text()).toContain('Add a ChatGPT plan')
    expect(button('Continue')?.disabled).toBe(true)
  })

  async function openPaste() {
    // The command is hidden until someone chooses a subscription. Let that
    // choice finish saving before a token is sent, or the later answer can
    // land first and then be overwritten.
    if (!button('Or paste a token')) {
      act(() => claudeCard().click())
      // Microtasks, not timers: a test may already have faked setTimeout.
      await act(async () => {
        await Promise.resolve()
      })
    }
    act(() => button('Or paste a token')!.click())
  }

  const command = () =>
    [...document.body.querySelectorAll('code')]
      .map((code) => code.textContent ?? '')
      .find((value) => value.startsWith('npx '))

  function paste(value: string) {
    const input = field()
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
      input.dispatchEvent(new Event('paste', { bubbles: true }))
    })
  }

  function submit() {
    act(() => {
      field().form!.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      )
    })
  }

  it('comes first, with a paste form that never keeps the token', async () => {
    await show({ ...empty, agent: fresh }, 'Choose your coding agent')
    expect(text()).toContain('Step 1 of 3')
    // The bar and the list agree: GitHub is still to do, not already skipped.
    expect(
      [...container.querySelectorAll('[data-setup-state]')].map((el) =>
        el.getAttribute('data-setup-state'),
      ),
    ).toEqual(['current', 'upcoming', 'upcoming'])
    expect(text()).not.toContain('Skipped for now')
    expect(text()).toContain('Connect GitHub')
    expect(text()).toContain('(to do)')
    // Credits are not offered for now (OFFER_CREDITS): a subscription only.
    expect(text()).not.toContain('Start with your trial credits')
    expect(button('Use OpenComputer credits')).toBeUndefined()
    expect(text()).toContain('Bring your own subscription.')
    expect(text()).not.toContain('on your trial credits')
    expect(command()).toBeUndefined()
    expect(capture).toHaveBeenCalledWith('computer.setup.agent_shown')
    expect(capture).toHaveBeenCalledWith('computer.setup.step_shown', {
      step: 'agent',
    })
    await openPaste()
    const input = field()
    expect(input.getAttribute('autocomplete')).toBe('off')

    // Once sent, the token is nowhere the page could show or keep it: not
    // the field, not the mutation's state, not react-query's cache (which
    // would hold a mutation's variables for minutes).
    computerApi.connectClaudeSubscription.mockResolvedValue({
      agent: { ...fresh, choice: 'claude', subscription: subscription('ok') },
      verified: true,
      via: 'pool',
    })
    paste(TOKEN)
    submit()
    expect(field().value).toBe('')
    await settle(() => text().includes('Step 2 of 3'), 'GitHub step')
    expect(computerApi.connectClaudeSubscription).toHaveBeenCalledWith(TOKEN)
    const mutations = client.getMutationCache().getAll()
    expect(mutations.length).toBeGreaterThan(0)
    for (const mutation of mutations) {
      expect(JSON.stringify(mutation.state)).not.toContain(TOKEN)
    }
    // The token write forgets its variables. Choosing the card does not.
    const tokenWrite = mutations.find(
      (mutation) =>
        typeof mutation.state.variables === 'string' &&
        mutation.state.variables.includes('sk-ant'),
    )
    expect(tokenWrite).toBeUndefined()
    expect(JSON.stringify(capture.mock.calls)).not.toContain(TOKEN)
    expect(container.innerHTML).not.toContain(TOKEN)
  })

  const card = (name: string) =>
    [...container.querySelectorAll('[role="radio"]')].find((radio) =>
      radio.textContent?.includes(name),
    ) as HTMLButtonElement
  const claudeCard = () => card('Claude')

  // The person comes back to the tab from the terminal or the browser.
  function refocus() {
    act(() => {
      focusManager.setFocused(false)
      focusManager.setFocused(true)
    })
  }

  it('stops renewing and waiting in a tab left open, until asked again', async () => {
    vi.useFakeTimers({
      toFake: [
        'setTimeout',
        'clearTimeout',
        'setInterval',
        'clearInterval',
        'Date',
      ],
    })
    let minted = 0
    computerApi.createConnectCode.mockImplementation(() =>
      Promise.resolve({
        code: `${CODE}${minted++}`,
        expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
      }),
    )
    computerApi.getComputer.mockResolvedValue({ ...empty, agent: fresh })
    act(() => {
      root.render(
        <QueryClientProvider client={client}>
          <AuthContext.Provider value={null}>
            <MemoryRouter initialEntries={['/computer']}>
              <Routes>
                <Route path="computer" element={<ComputerPage />} />
                <Route
                  path="managed-agents/connections"
                  element={<ConnectionsPage />}
                />
              </Routes>
            </MemoryRouter>
          </AuthContext.Provider>
        </QueryClientProvider>,
      )
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100)
    })
    act(() => claudeCard().click())
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100)
    })
    expect(command()).toBeDefined()
    // An hour with nobody acting: renewed for half an hour, then left.
    for (let i = 0; i < 60; i++)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000)
      })
    expect(computerApi.createConnectCode.mock.calls.length).toBeLessThanOrEqual(
      4,
    )
    expect(text()).toContain('This command expired.')
    expect(text()).not.toContain('Waiting for you to sign in')
    const reads = computerApi.getComputer.mock.calls.length
    const mints = computerApi.createConnectCode.mock.calls.length
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30 * 60_000)
    })
    // Coming back to the tab mints nothing either.
    refocus()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100)
    })
    expect(computerApi.createConnectCode.mock.calls.length).toBe(mints)
    // Only the page's own slow poll (every 30 s) is left.
    expect(
      computerApi.getComputer.mock.calls.length - reads,
    ).toBeLessThanOrEqual(61)
    expect(computerApi.createConnectCode.mock.calls.length).toBe(mints)
    // Asked again: a fresh command, and the wait is back.
    act(() => button('Get a new command')!.click())
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100)
    })
    expect(computerApi.createConnectCode.mock.calls.length).toBe(mints + 1)
    expect(text()).toContain('Waiting for you to sign in')
  })

  it('keeps the command across a reload, and gives a new one on request', async () => {
    await show({ ...empty, agent: fresh }, 'Choose your coding agent')
    act(() => claudeCard().click())
    await settle(() => command() !== undefined, 'command')
    // A reload: a new page, the same tab. The card is chosen again; the
    // stored code is the one already minted.
    act(() => root.unmount())
    client.clear()
    root = createRoot(container)
    await show({ ...empty, agent: fresh }, 'Choose your coding agent')
    act(() => claudeCard().click())
    await settle(() => command() !== undefined, 'command again')
    expect(command()).toContain(CODE)
    expect(computerApi.createConnectCode).toHaveBeenCalledTimes(1)

    computerApi.createConnectCode.mockResolvedValue({
      code: CODE_2,
      expiresAt: inTenMinutes(),
    })
    act(() => button('Get a new command')!.click())
    await settle(() => command()?.includes(CODE_2) === true, 'new command')
    expect(computerApi.createConnectCode).toHaveBeenCalledTimes(2)
  })
})
