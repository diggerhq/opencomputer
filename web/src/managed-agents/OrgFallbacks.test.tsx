// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const computerApi = vi.hoisted(() => ({ getOrgFallbacks: vi.fn() }))
vi.mock('./computer-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./computer-api')>()),
  ...computerApi,
}))

const client = vi.hoisted(() => ({ getOrgMembers: vi.fn() }))
vi.mock('@/api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/api/client')>()),
  ...client,
}))

const { OrgFallbacks } = await import('./OrgFallbacks')

const backupKey = {
  id: 'fb_1',
  kind: 'api_key' as const,
  label: 'Backup key',
  last4: 'a1b2',
  setAt: '2026-11-20T10:00:00.000Z',
  health: 'serving' as const,
}

let root: Root | undefined
let container: HTMLDivElement

async function render(canManage: boolean) {
  computerApi.getOrgFallbacks.mockResolvedValue({
    fallbacks: { anthropic: [backupKey], openai: [] },
    canManage,
  })
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  act(() => {
    root?.render(
      <QueryClientProvider client={client}>
        <OrgFallbacks />
      </QueryClientProvider>,
    )
  })
  for (let tick = 0; tick < 3; tick++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }
}

const addButtons = () =>
  [...container.querySelectorAll('button')].filter((button) =>
    button.textContent?.includes('Add fallback'),
  )

beforeEach(() => {
  ;(
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true
  client.getOrgMembers.mockResolvedValue([
    { email: 'igor@acme.dev', name: 'Igor', role: 'owner' },
    { email: 'alex@acme.dev', name: 'Alex', role: 'member' },
    { email: 'mo@acme.dev', name: 'Mohamed', role: 'admin' },
  ])
})

afterEach(() => {
  act(() => root?.unmount())
  container.remove()
  vi.clearAllMocks()
})

describe('OrgFallbacks', () => {
  it('lets an admin add and manage fallbacks', async () => {
    await render(true)
    expect(addButtons()).toHaveLength(2)
    expect(
      addButtons().every((button) => !button.hasAttribute('aria-disabled')),
    ).toBe(true)
    expect(
      container.querySelector('[aria-label="Actions for Backup key"]'),
    ).not.toBeNull()
    expect(container.textContent).not.toContain('Only an organization admin')
    // An admin doesn't need anyone's name: the member list isn't fetched.
    expect(client.getOrgMembers).not.toHaveBeenCalled()
  })

  it('tells a member that only an admin can change them', async () => {
    await render(false)
    expect(container.textContent).toContain(
      'Only an organization admin can add, reorder or remove fallbacks.',
    )
    expect(container.textContent).toContain('Ask Igor or Mohamed to add one.')
    expect(container.textContent).not.toContain('Alex')
    // Each list keeps its Add button in place, disabled, so the reason is where they look.
    expect(addButtons()).toHaveLength(2)
    expect(
      addButtons().every(
        (button) => button.getAttribute('aria-disabled') === 'true',
      ),
    ).toBe(true)
    expect(addButtons()[0].getAttribute('aria-label')).toContain(
      'Only an organization admin',
    )
    expect(
      container.querySelector('[aria-label="Actions for Backup key"]'),
    ).toBeNull()
    // Clicking it opens nothing.
    act(() => addButtons()[0].click())
    expect(document.querySelector('[role="dialog"]')).toBeNull()
  })

  it('names two admins at most', async () => {
    client.getOrgMembers.mockResolvedValue(
      ['Igor', 'Mohamed', 'Sam'].map((name) => ({
        email: `${name}@acme.dev`,
        name,
        role: 'admin',
      })),
    )
    await render(false)
    expect(container.textContent).toContain(
      'Ask Igor, Mohamed or another admin to add one.',
    )
  })

  it('still says to ask an admin when the member list is unavailable', async () => {
    client.getOrgMembers.mockRejectedValue(new Error('offline'))
    await render(false)
    expect(container.textContent).toContain(
      'Ask one if you need a fallback added.',
    )
  })
})
