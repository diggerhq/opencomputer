// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  ManagedAgentDeployment,
  ManagedSlackSetup,
} from './api'

const api = vi.hoisted(() => ({
  getManagedProject: vi.fn(),
  getManagedAgentDeployment: vi.fn(),
  getManagedAgentChannels: vi.fn(),
  findManagedSlackSetup: vi.fn(),
  startManagedSlackSetup: vi.fn(),
  authorizeManagedSlackSetup: vi.fn(),
  cancelManagedSlackSetup: vi.fn(),
  getManagedSlackSetup: vi.fn(),
  startManagedAgentSlack: vi.fn(),
  completeManagedAgentSlack: vi.fn(),
  bindManagedAgentSlackDestination: vi.fn(),
  disconnectManagedAgentSlack: vi.fn(),
  displayManagedAgentName: (agent: { id: string; name?: string }) =>
    agent.name || agent.id,
}))
vi.mock('./api', () => api)

// Slack's consent page opens in this tab; the test only records where.
const assign = vi.fn()

// Imported after the mocks so the component sees the fakes.
const { ManagedProjectSlack } = await import('./Slack')

const project = {
  project: {
    id: 'prj_1',
    slug: 'slack-coder',
    name: 'slack-coder',
    environments: [
      {
        name: 'development',
        agentId: 'coder',
        activeDeploymentId: 'dep_coder',
        updatedAt: '2026-09-17T00:00:00.000Z',
      },
      {
        name: 'production',
        agentId: 'coder',
        activeDeploymentId: 'dep_coder_production',
        updatedAt: '2026-09-17T00:00:00.000Z',
      },
    ],
    agents: [{ id: 'coder', name: 'Coder' }],
    createdAt: '2026-09-17T00:00:00.000Z',
    updatedAt: '2026-09-17T00:00:00.000Z',
  },
}

// The example's shape: no channel declaration, so the agent gets a dedicated
// app that receives mentions and direct messages.
const dedicatedDeployment: ManagedAgentDeployment = {
  id: 'dep_coder',
  agentId: 'coder',
  alias: 'development',
  channels: [],
  connections: [],
  createdAt: '2026-09-17T00:00:00.000Z',
  memory: [],
  projectDeployment: {
    id: 'pd_1',
    digest: 'digest',
    localAgentId: 'coder',
    agents: [{ localId: 'coder', agentId: 'coder' }],
    resources: { channels: [], channelRegistrations: [], schedules: [] },
  },
}

function setup(overrides: Partial<ManagedSlackSetup> = {}): ManagedSlackSetup {
  return {
    id: 'setup_1',
    requestKey: 'stored_0123456789',
    projectId: 'prj_1',
    agentId: 'coder',
    alias: 'development',
    channelId: 'slack',
    name: 'Patch',
    connectionId: 'channel_1',
    phase: 'prepared',
    actions: ['create', 'cancel'],
    createdAt: '2026-09-17T00:00:00.000Z',
    updatedAt: '2026-09-17T00:00:00.000Z',
    ...overrides,
  }
}

function button(scope: ParentNode, label: string): HTMLButtonElement {
  const match = [...scope.querySelectorAll('button')].find(
    (element) => element.textContent?.trim() === label,
  )
  if (!(match instanceof HTMLButtonElement))
    throw new Error(`Button not found: ${label}`)
  return match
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

function typeInto(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    'value',
  )!.set!.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

function LocationProbe() {
  const location = useLocation()
  return <span data-testid="search">{location.search}</span>
}

describe('ManagedProjectSlack', () => {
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
    for (const fn of Object.values(api)) {
      if (typeof fn === 'function' && 'mockReset' in fn) fn.mockReset()
    }
    assign.mockReset()
    vi.spyOn(window.location, 'assign').mockImplementation(assign)
    api.getManagedProject.mockResolvedValue(project)
    api.getManagedAgentDeployment.mockResolvedValue(dedicatedDeployment)
    api.getManagedAgentChannels.mockResolvedValue([])
    api.findManagedSlackSetup.mockResolvedValue(null)
  })

  afterEach(() => {
    act(() => root.unmount())
    client.clear()
    container.remove()
    document.body.replaceChildren()
    vi.restoreAllMocks()
  })

  function render(
    path = '/projects/prj_1/connections?environment=development',
    environment: 'development' | 'production' = 'development',
  ) {
    act(() => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={[path]}>
            <ManagedProjectSlack projectId="prj_1" environment={environment} />
            <LocationProbe />
          </MemoryRouter>
        </QueryClientProvider>,
      )
    })
  }

  const text = () => container.textContent ?? ''

  it('leaves no configuration token in the mutation cache', async () => {
    render()
    await settle(() => text().includes('Create Slack bot'), 'the slot')
    act(() => button(container, 'Create Slack bot').click())
    await settle(
      () => document.body.querySelector('#managed-slack-setup-token') !== null,
      'the dialog',
    )
    const tokenInput = document.body.querySelector(
      '#managed-slack-setup-token',
    ) as HTMLInputElement
    act(() => typeInto(tokenInput, 'xoxe.xoxp-secret-token'))
    api.startManagedSlackSetup.mockResolvedValueOnce(
      setup({
        error: {
          code: 'slack_configuration_token_invalid',
          message: 'invalid_auth',
          recoverable: true,
          at: '2026-09-17T00:01:00.000Z',
        },
      }),
    )
    act(() =>
      button(
        tokenInput.closest('[role="dialog"]') as HTMLElement,
        'Create Slack bot',
      ).click(),
    )
    await settle(
      () =>
        document.body.textContent?.includes(
          'Slack rejected the configuration token',
        ) ?? false,
      'the rejection',
    )
    expect(api.startManagedSlackSetup).toHaveBeenCalledWith(
      expect.objectContaining({ configurationToken: 'xoxe.xoxp-secret-token' }),
    )
    const states = client
      .getMutationCache()
      .getAll()
      .map((mutation) => JSON.stringify(mutation.state))
    expect(states.join('\n')).not.toContain('xoxe.xoxp-secret-token')
  })
})
