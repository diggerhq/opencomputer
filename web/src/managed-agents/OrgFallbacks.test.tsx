// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({
  getOrgFallbacks: vi.fn(),
  addOrgFallback: vi.fn(),
  createOrgFallbackConnectCode: vi.fn(),
}))
vi.mock('./computer-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./computer-api')>()),
  ...api,
}))
const errors = vi.hoisted(() => ({
  notifySuccess: vi.fn(),
  notifyError: vi.fn(),
}))
vi.mock('@/lib/errors', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/errors')>()),
  ...errors,
}))

import type { OrgFallback } from './computer-api'

const { OrgFallbacks } = await import('./OrgFallbacks')

const key = {
  id: 'fb_00000000000000b1',
  kind: 'api_key' as const,
  label: 'Codex key',
  last4: 'T2kd',
  addedBy: 'Mohamed',
  setAt: '2026-12-01T10:00:00.000Z',
  health: 'serving' as const,
}
const login = {
  ...key,
  id: 'fb_00000000000000b2',
  kind: 'subscription' as const,
  label: 'Team login',
  last4: 'team',
  health: 'standby' as const,
}

const lists = (openai: OrgFallback[] = [key], connect = true) => ({
  fallbacks: { anthropic: [], openai },
  canManage: true,
  connect,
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
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  document.body.innerHTML = ''
  vi.clearAllMocks()
})

async function render() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  act(() => {
    root.render(
      <QueryClientProvider client={client}>
        <OrgFallbacks />
      </QueryClientProvider>,
    )
  })
  await until(() => Boolean(container.textContent))
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

function buttons(label: string) {
  return [...document.querySelectorAll('button')].filter(
    (el) => el.textContent?.trim() === label,
  )
}

function type(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    'value',
  )?.set?.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

const dialog = () => document.querySelector('[role="dialog"]')

// Until `done`, however slow the run.
async function until(done: () => boolean) {
  for (let i = 0; i < 100 && !done(); i++) await flush()
}

describe('organization fallbacks', () => {
  it('connects a ChatGPT subscription with a command and closes when it lands', async () => {
    api.getOrgFallbacks.mockResolvedValue(lists())
    api.createOrgFallbackConnectCode.mockResolvedValue({
      code: 'oc_7K2M9QXH4TRW8BNA',
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    })
    await render()
    expect(container.textContent).toContain('Codex key')
    act(() => buttons('Add fallback')[1]?.click())
    const subscription = [...document.querySelectorAll('[role="radio"]')].find(
      (el) => el.textContent?.includes('Subscription'),
    ) as HTMLElement
    act(() => subscription.click())
    expect(dialog()?.textContent).toContain('may break OpenAI')
    expect(dialog()?.textContent).not.toContain('paste a setup token')
    act(() =>
      type(
        document.querySelector('input[aria-label="Name"]') as HTMLInputElement,
        'Team login',
      ),
    )
    // The sign-in lands while the command is up.
    api.getOrgFallbacks.mockResolvedValue(lists([key, login]))
    act(() => buttons('Get the command')[0]?.click())
    await until(() => !dialog())
    expect(api.createOrgFallbackConnectCode).toHaveBeenCalledWith(
      'openai',
      'Team login',
    )
    expect(errors.notifySuccess).toHaveBeenCalledWith(
      'Team login is connected.',
      "It's number 2 in the list.",
    )
    expect(dialog()).toBeNull()
    expect(container.textContent).toContain('ChatGPT subscription …team')
  })

  it('shows the command for the code it minted', async () => {
    api.getOrgFallbacks.mockResolvedValue(lists([]))
    api.createOrgFallbackConnectCode.mockResolvedValue({
      code: 'oc_7K2M9QXH4TRW8BNA',
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    })
    await render()
    act(() => buttons('Add fallback')[0]?.click())
    const subscription = [...document.querySelectorAll('[role="radio"]')].find(
      (el) => el.textContent?.includes('Subscription'),
    ) as HTMLElement
    act(() => subscription.click())
    expect(dialog()?.textContent).toContain('may break Anthropic')
    act(() => buttons('Get the command')[0]?.click())
    await until(() => Boolean(dialog()?.textContent?.includes('--code')))
    expect(api.createOrgFallbackConnectCode).toHaveBeenCalledWith(
      'anthropic',
      undefined,
    )
    expect(dialog()?.textContent).toContain(
      'npx -y @opencomputer/cli@latest model connect claude --code oc_7K2M9QXH4TRW8BNA',
    )
    expect(dialog()?.textContent).toContain('Waiting for the sign-in')
  })

  it('still takes a pasted Claude setup token', async () => {
    api.getOrgFallbacks.mockResolvedValue(lists([]))
    await render()
    act(() => buttons('Add fallback')[0]?.click())
    const subscription = [...document.querySelectorAll('[role="radio"]')].find(
      (el) => el.textContent?.includes('Subscription'),
    ) as HTMLElement
    act(() => subscription.click())
    expect(document.querySelector('input[type="password"]')).toBeNull()
    act(() => buttons('Or paste a setup token')[0]?.click())
    expect(
      document.querySelector('input[aria-label="Setup token"]'),
    ).not.toBeNull()
    expect(buttons('Get the command')).toHaveLength(0)
    expect(buttons('Use the command instead')).toHaveLength(1)
  })

  it('offers Codex API keys only where subscriptions cannot be connected', async () => {
    api.getOrgFallbacks.mockResolvedValue(lists([], false))
    await render()
    act(() => buttons('Add fallback')[1]?.click())
    expect(document.querySelector('[role="radiogroup"]')).toBeNull()
    expect(
      document.querySelector('input[aria-label="OpenAI API key"]'),
    ).not.toBeNull()
    act(() => buttons('Cancel')[0]?.click())
    act(() => buttons('Add fallback')[0]?.click())
    const subscription = [...document.querySelectorAll('[role="radio"]')].find(
      (el) => el.textContent?.includes('Subscription'),
    ) as HTMLElement
    act(() => subscription.click())
    expect(
      document.querySelector('input[aria-label="Setup token"]'),
    ).not.toBeNull()
    expect(buttons('Use the command instead')).toHaveLength(0)
  })
})
