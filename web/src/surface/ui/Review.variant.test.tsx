// @vitest-environment happy-dom
// The review's two placements (work 171 §3.3, item 10; 025 §8.12.8): an
// overlay over the main column, as today, or a pane beside a conversation.
// Either way Escape is the surface's one chain (keys.ts), not the review's.

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createStore } from 'zustand/vanilla'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NOWHERE } from '../host'
import { SurfaceContext } from '../hooks'
import { emptyRows } from '../store/rows'
import type { Surface } from '../store/surface-store'
import { bindKeys } from './keys'

vi.mock('@pierre/diffs/react', () => ({
  FileDiff: () => null,
  Virtualizer: ({ children }: { children: React.ReactNode }) => children,
}))
vi.mock('@pierre/diffs', () => ({
  parsePatchFiles: () => [],
}))

const { default: Review } = await import('./Review')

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

function draw(variant?: 'pane' | 'overlay') {
  const store = createStore(() => ({
    rows: emptyRows(),
    palette: false,
    keysSheet: false,
    toasts: [],
    loc: { ...NOWHERE, result: 'res_1' },
  }))
  const surface = {
    store,
    host: { platform: 'web' as const },
    closeResult: vi.fn(),
    setPalette: vi.fn(),
    setKeysSheet: vi.fn(),
    get: store.getState,
  }
  act(() => {
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <SurfaceContext.Provider value={surface as unknown as Surface}>
          <div className="relative flex">
            <section data-conversation />
            {variant ? (
              <Review resultId="res_1" variant={variant} />
            ) : (
              <Review resultId="res_1" />
            )}
          </div>
        </SurfaceContext.Provider>
      </QueryClientProvider>,
    )
  })
  return surface
}

const pane = () => el.querySelector<HTMLElement>('[data-pane=review]')!
const escape = () =>
  window.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape' }),
  )

describe('the review, placed', () => {
  it('is an overlay over the main column unless told otherwise', () => {
    draw()
    expect(pane().dataset.variant).toBe('overlay')
    expect(pane().className).toContain('absolute inset-0')
  })

  it('is a pane in the row, beside the conversation', () => {
    draw('pane')
    expect(pane().dataset.variant).toBe('pane')
    expect(pane().className).not.toContain('absolute')
    expect(pane().className).toContain('flex-1')
    expect(pane().className).toContain('border-l')
    // The conversation is still its sibling, not covered.
    expect(pane().previousElementSibling?.hasAttribute('data-conversation')).toBe(
      true,
    )
    // Its way back is the same.
    expect(pane().querySelector('button')?.textContent).toContain('Back')
  })

  it('does not listen for Escape itself; the one chain closes it', () => {
    for (const variant of ['overlay', 'pane'] as const) {
      const surface = draw(variant)
      escape()
      expect(surface.closeResult).not.toHaveBeenCalled()
      const unbind = bindKeys(el, surface as unknown as Surface)
      escape()
      expect(surface.closeResult).toHaveBeenCalledOnce()
      unbind()
    }
  })
})
