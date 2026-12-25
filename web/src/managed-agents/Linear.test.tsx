// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ManagedLinearConnection } from './api'

const api = vi.hoisted(() => ({
  getManagedProject: vi.fn(),
  listManagedLinearConnections: vi.fn(),
  createManagedLinearConnection: vi.fn(),
  setManagedLinearCredentials: vi.fn(),
  authorizeManagedLinearConnection: vi.fn(),
  disconnectManagedLinearConnection: vi.fn(),
  displayManagedAgentName: (agent: { id: string; name?: string }) =>
    agent.name || agent.id,
}))
vi.mock('./api', () => api)

// Linear's authorization page opens in this tab; the test only records where.
const assign = vi.fn()

const { ManagedProjectLinear } = await import('./Linear')

const project = {
  project: {
    id: 'prj_1',
    slug: 'linear-agent',
    name: 'linear-agent',
    environments: [
      {
        name: 'development',
        agentId: 'coder',
        activeDeploymentId: 'dep_dev',
        updatedAt: '2026-10-02T00:00:00.000Z',
      },
      { name: 'production', updatedAt: '2026-10-02T00:00:00.000Z' },
    ],
    agents: [{ id: 'coder', name: 'Coder' }],
    createdAt: '2026-10-02T00:00:00.000Z',
    updatedAt: '2026-10-02T00:00:00.000Z',
  },
}

const WEBHOOK_URL = 'https://hooks.example.test/v1/webhooks/linear/lc_1/tok'
const CREATE_APP_URL =
  'https://linear.app/settings/api/applications/new?name=Patch'

function connection(
  overrides: Partial<ManagedLinearConnection> = {},
): ManagedLinearConnection {
  return {
    id: 'lc_1',
    projectId: 'prj_1',
    environment: 'development',
    agentId: 'coder',
    name: 'Patch',
    status: 'pending',
    webhookUrl: WEBHOOK_URL,
    createAppUrl: CREATE_APP_URL,
    health: {
      state: 'awaiting_credentials',
      message: 'Create the app in Linear, then paste its credentials.',
    },
    revision: 1,
    createdAt: '2026-10-02T00:00:00.000Z',
    updatedAt: '2026-10-02T00:00:00.000Z',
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

function input(id: string): HTMLInputElement {
  const element = document.body.querySelector(`#${id}`)
  if (!(element instanceof HTMLInputElement))
    throw new Error(`Input not found: ${id}`)
  return element
}

function LocationProbe() {
  const location = useLocation()
  return <span data-testid="search">{location.search}</span>
}

describe('ManagedProjectLinear', () => {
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
    api.listManagedLinearConnections.mockResolvedValue([])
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
  ) {
    act(() => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={[path]}>
            <ManagedProjectLinear projectId="prj_1" />
            <LocationProbe />
          </MemoryRouter>
        </QueryClientProvider>,
      )
    })
  }

  const text = () => container.textContent ?? ''
  const body = () => document.body.textContent ?? ''

  it('keeps the pasted Linear secrets out of every cache', async () => {
    render()
    await settle(() => text().includes('Create Linear agent'), 'the rows')
    act(() => button(container, 'Create Linear agent').click())
    await settle(
      () => document.body.querySelector('#managed-linear-name') !== null,
      'the dialog',
    )

    act(() => typeInto(input('managed-linear-name'), 'Patch'))
    api.createManagedLinearConnection.mockResolvedValue({
      connectionId: 'lc_1',
      webhookUrl: WEBHOOK_URL,
      createAppUrl: CREATE_APP_URL,
      connection: connection({
        webhookUrl: undefined,
        createAppUrl: undefined,
      }),
    })
    act(() => button(document.body, 'Create').click())
    await settle(
      () => body().includes('Open Linear to create the app'),
      'the create-app step',
    )

    act(() => button(document.body, 'I created the app').click())
    await settle(
      () =>
        document.body.querySelector('#managed-linear-client-secret') !== null,
      'the credentials step',
    )

    act(() => {
      typeInto(input('managed-linear-client-id'), 'client-id')
      typeInto(input('managed-linear-client-secret'), 'client-secret-value')
      typeInto(input('managed-linear-signing-secret'), 'signing-secret-value')
    })
    api.setManagedLinearCredentials.mockResolvedValue(
      connection({
        clientId: 'client-id',
        health: {
          state: 'awaiting_authorization',
          message: 'Authorize the app in Linear to finish setup.',
        },
      }),
    )
    act(() => button(document.body, 'Save credentials').click())
    await settle(
      () => body().includes('Credentials saved'),
      'the authorize step',
    )
    expect(api.setManagedLinearCredentials).toHaveBeenCalledWith('lc_1', {
      clientId: 'client-id',
      clientSecret: 'client-secret-value',
      signingSecret: 'signing-secret-value',
    })

    const caches = [
      ...client
        .getMutationCache()
        .getAll()
        .map((mutation) => JSON.stringify(mutation.state)),
      ...client
        .getQueryCache()
        .getAll()
        .map((query) => JSON.stringify(query.state)),
    ].join('\n')
    expect(caches).not.toContain('client-secret-value')
    expect(caches).not.toContain('signing-secret-value')
    expect(body()).not.toContain('client-secret-value')
  })
})
