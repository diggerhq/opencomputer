// @vitest-environment happy-dom
// The frame every side pane shares (work 171 §3.3, item 7): the width and
// hidden are the surface's, the rail shows while it is collapsed, and the
// tabs and the body are its caller's.

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { createStore } from 'zustand/vanilla'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@/components/ui/tooltip'
import { SurfaceContext } from '../hooks'
import { SIDE_WIDTH } from '../store/surface-state'
import type { Surface } from '../store/surface-store'
import { SidePane, SideTab } from './SidePane'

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

function draw(o: { hidden: boolean; sheet?: boolean }) {
  const store = createStore(() => ({ sideHidden: o.hidden, sideWidth: 412 }))
  const surface = {
    store,
    get: store.getState,
    toggleSide: vi.fn(),
    setSideWidth: vi.fn(),
  }
  const onSheet = vi.fn()
  const onTab = vi.fn()
  act(() => {
    root.render(
      <SurfaceContext.Provider value={surface as unknown as Surface}>
        <TooltipProvider>
          <SidePane
            name="standing"
            rail={<button data-rail>3</button>}
            tabs={
              <>
                <SideTab on>Standing</SideTab>
                <SideTab on={false} onClick={onTab}>
                  Device
                </SideTab>
              </>
            }
            sheet={o.sheet ?? false}
            onSheet={onSheet}
          >
            <p data-body>Stands at: review</p>
          </SidePane>
        </TooltipProvider>
      </SurfaceContext.Provider>,
    )
  })
  return { surface, onSheet, onTab }
}

const pane = () => el.querySelector<HTMLElement>('aside[aria-label="Side pane"]')!
const button = (label: string) =>
  el.querySelector<HTMLElement>(`button[aria-label="${label}"]`)!
const click = (b: Element) =>
  act(() => {
    b.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })

describe('SidePane', () => {
  it("frames its caller's tabs and body at the surface's width", () => {
    draw({ hidden: false })
    expect(pane().dataset.side).toBe('standing')
    expect(pane().style.width).toBe('412px')
    expect(pane().querySelector('[data-body]')?.textContent).toBe(
      'Stands at: review',
    )
    const tabs = [...pane().querySelectorAll('[role=tablist] [role=tab]')]
    expect(tabs.map((t) => t.textContent)).toEqual(['Standing', 'Device'])
    expect(tabs.map((t) => t.getAttribute('aria-selected'))).toEqual([
      'true',
      'false',
    ])
    // Shown: no rail, and the pane is not hidden on a wide window.
    expect(el.querySelector('[data-rail]')).toBeNull()
    expect(pane().className).not.toContain('min-[701px]:hidden')
    // Not open as a sheet: hidden on a phone.
    expect(pane().className).toContain('max-[700px]:hidden')
  })

  it('collapses to the rail its caller gave', () => {
    draw({ hidden: true })
    expect(el.querySelector('[data-rail]')?.textContent).toBe('3')
    expect(pane().className).toContain('min-[701px]:hidden')
  })

  it('is a sheet on a phone while open, with a way back', () => {
    const { onSheet } = draw({ hidden: false, sheet: true })
    expect(pane().className).not.toContain('max-[700px]:hidden')
    click(button('Back to the conversation'))
    expect(onSheet).toHaveBeenCalledWith(false)
  })

  it('hides, resets its width and flips tabs through the surface and its caller', () => {
    const { surface, onTab } = draw({ hidden: false })
    click(button('Hide side pane'))
    expect(surface.toggleSide).toHaveBeenCalledOnce()
    const edge = pane().querySelector('[role=separator]')!
    act(() => {
      edge.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    })
    expect(surface.setSideWidth).toHaveBeenCalledWith(SIDE_WIDTH)
    click(pane().querySelectorAll('[role=tab]')[1])
    expect(onTab).toHaveBeenCalledOnce()
  })
})
