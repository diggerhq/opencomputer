// @vitest-environment happy-dom
// The palette's keys (work 171 §3.3, item 11): Escape is the surface's one
// chain (keys.ts), which closes one layer a press; Enter starts and stays;
// ⌘⏎ does nothing here.

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { createStore } from 'zustand/vanilla'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NOWHERE } from '../host'
import { SurfaceContext } from '../hooks'
import { emptyRows } from '../store/rows'
import type { Surface } from '../store/surface-store'
import { createViews } from '../store/views'
import { KeysSheet } from './Chrome'
import { bindKeys } from './keys'
import { Palette } from './Palette'

let root: Root
let el: HTMLDivElement
let unbind: () => void = () => {}

beforeEach(() => {
  ;(
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true
  el = document.createElement('div')
  document.body.append(el)
  root = createRoot(el)
})
afterEach(() => {
  unbind()
  act(() => root.unmount())
  el.remove()
})

function draw(over: { keysSheet?: boolean; result?: string; draft?: string }) {
  const store = createStore(() => ({
    rows: emptyRows(),
    me: null,
    counts: { earlier: 0 },
    palette: true,
    keysSheet: over.keysSheet ?? false,
    toasts: [],
    drafts: { pal: over.draft ?? '' },
    draftAttachments: {},
    attachments: [],
    canAttach: true,
    loc: { ...NOWHERE, result: over.result ?? null },
  }))
  const surface = {
    store,
    host: { platform: 'web' as const },
    views: createViews(),
    get: store.getState,
    setPalette: vi.fn((palette: boolean) => store.setState({ palette })),
    setKeysSheet: vi.fn((keysSheet: boolean) => store.setState({ keysSheet })),
    closeResult: vi.fn(() =>
      store.setState((s) => ({ loc: { ...s.loc, result: null } })),
    ),
    setDraft: vi.fn((key: string, text: string) =>
      store.setState((s) => ({ drafts: { ...s.drafts, [key]: text } })),
    ),
    start: vi.fn(),
    toast: vi.fn(),
    search: vi.fn(() => Promise.resolve([])),
    openThread: vi.fn(),
    openTrack: vi.fn(),
  }
  act(() => {
    root.render(
      <SurfaceContext.Provider value={surface as unknown as Surface}>
        <Palette />
        <KeysSheet />
      </SurfaceContext.Provider>,
    )
  })
  unbind = bindKeys(el, surface as unknown as Surface)
  return surface
}

const box = () => document.querySelector<HTMLTextAreaElement>('textarea')!
const press = (key: string, more?: KeyboardEventInit) =>
  act(() => {
    ;(box() ?? document.body).dispatchEvent(
      new KeyboardEvent('keydown', {
        key,
        code: key,
        bubbles: true,
        cancelable: true,
        ...more,
      }),
    )
  })

describe('the palette', () => {
  it('closes on Escape through the one chain, and nothing under it does', () => {
    const surface = draw({ result: 'res_1' })
    expect(box()).toBeTruthy()
    press('Escape')
    expect(surface.setPalette.mock.calls).toEqual([[false]])
    expect(box()).toBeNull()
    expect(surface.closeResult).not.toHaveBeenCalled()
    // The next press is the next layer's.
    press('Escape')
    expect(surface.closeResult).toHaveBeenCalledOnce()
  })

  it('is under the keys sheet: Escape closes the sheet first', () => {
    const surface = draw({ keysSheet: true })
    press('Escape')
    expect(surface.setKeysSheet.mock.calls).toEqual([[false]])
    expect(surface.setPalette).not.toHaveBeenCalled()
    press('Escape')
    expect(surface.setPalette.mock.calls).toEqual([[false]])
  })

  it('starts on Enter and stays where the person is', () => {
    const surface = draw({ draft: 'Fix the slow query' })
    press('Enter')
    expect(surface.start.mock.calls).toEqual([
      ['Fix the slow query', { open: false }],
    ])
    expect(surface.toast).toHaveBeenCalledWith({ text: 'Started' })
    expect(surface.setPalette).toHaveBeenCalledWith(false)
  })

  it('does nothing on ⌘⏎ or Ctrl+⏎, and offers neither', () => {
    const surface = draw({ draft: 'Fix the slow query' })
    press('Enter', { metaKey: true })
    press('Enter', { ctrlKey: true })
    expect(surface.start).not.toHaveBeenCalled()
    expect(surface.setPalette).not.toHaveBeenCalled()
    expect(box().value).toBe('Fix the slow query')
    const dialog = document.querySelector('[role=dialog]')!
    expect(dialog.textContent).toContain('start')
    expect(dialog.textContent).not.toContain('⌘↩')
    expect(dialog.textContent).not.toContain('start and open')
  })
})
