// @vitest-environment happy-dom
// A sent file in the review: the HTML page and the screenshot render, and a
// failed read explains itself instead of stopping at "Could not load".

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createStore } from 'zustand/vanilla'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ResultRow } from '@opencomputer/sdk/computer'
import { SurfaceContext } from '../hooks'
import { emptyRows } from '../store/rows'
import type { Surface } from '../store/surface-store'

vi.mock('@pierre/diffs/react', () => ({
  FileDiff: () => null,
  Virtualizer: ({ children }: { children: React.ReactNode }) => children,
}))
vi.mock('@pierre/diffs', () => ({
  parsePatchFiles: () => [],
}))

const { default: Review } = await import('./Review')

const HTML = '<!doctype html><h1>Bean There</h1>'
const ID = 'res_0123456789abcdef'

function row(over: Partial<ResultRow>): ResultRow {
  return {
    kind: 'result',
    id: ID,
    version: 1,
    sessionId: 'cs_0123456789abcdef',
    type: 'document',
    ref: '/workspace/bean-there/index.html',
    title: 'Bean There landing page (single HTML file)',
    state: null,
    stateAt: null,
    meta: null,
    pull: null,
    ...over,
  }
}

let root: Root
let el: HTMLDivElement

beforeEach(() => {
  ;(
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true
  el = document.createElement('div')
  document.body.append(el)
  root = createRoot(el)
})
afterEach(() => {
  act(() => root.unmount())
  el.remove()
})

function draw(result: ResultRow, file: (id: string) => Promise<Blob>) {
  const rows = { ...emptyRows(), result: new Map([[result.id, result]]) }
  const store = createStore(() => ({
    rows,
    palette: false,
    keysSheet: false,
    me: 'usr_1',
  }))
  const surface = {
    store,
    host: { platform: 'web' as const },
    file,
    closeResult: vi.fn(),
    get: store.getState,
  }
  act(() => {
    root.render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <SurfaceContext.Provider value={surface as unknown as Surface}>
          <Review resultId={result.id} />
        </SurfaceContext.Provider>
      </QueryClientProvider>,
    )
  })
}

async function until(ready: () => boolean) {
  for (let i = 0; i < 40; i += 1) {
    if (ready()) return
    await act(() => new Promise((r) => setTimeout(r, 10)))
  }
  throw new Error(el.innerHTML || 'empty')
}

describe('the review of a sent file', () => {
  it('renders the HTML page instead of stopping at Could not load', async () => {
    draw(row({}), () =>
      Promise.resolve(new Blob([HTML], { type: 'text/plain' })),
    )
    await until(() =>
      (el.querySelector('iframe')?.getAttribute('srcdoc') ?? '').includes(
        'Bean There',
      ),
    )
    const frame = el.querySelector('iframe')
    expect(frame?.getAttribute('sandbox')).toBe('')
    expect(el.textContent).not.toContain('Could not load')
  })
})
