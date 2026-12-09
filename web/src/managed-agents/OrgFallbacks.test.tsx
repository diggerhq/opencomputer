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
  })

  it('tells a member that only an admin can change them', async () => {
    await render(false)
    expect(container.textContent).toContain(
      'Only an organization admin can add, reorder or remove fallbacks.',
    )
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
})
