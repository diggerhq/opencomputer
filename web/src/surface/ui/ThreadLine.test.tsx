// @vitest-environment happy-dom
// The line under a thread's box (ThreadLine): what stands at its left in each state, and that Done is
// the same quiet button when the agent proposes it.

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@/components/ui/tooltip'
import { SurfaceContext } from '../hooks'
import type { Surface } from '../store/surface-store'
import type { ThreadView } from '../store/views'
import { ThreadLine } from './ThreadLine'

const surface = { canLink: true, stop: vi.fn(), reopen: vi.fn(), keep: vi.fn(), copyLink: vi.fn() }
const onDone = vi.fn()

let root: Root
let el: HTMLDivElement
beforeEach(() => {
  vi.clearAllMocks()
  el = document.createElement('div')
  document.body.append(el)
  root = createRoot(el)
})
afterEach(() => {
  act(() => root.unmount())
  el.remove()
})

const draw = (over: Partial<ThreadView> = {}, working = false) =>
  act(() =>
    root.render(
      <SurfaceContext.Provider value={surface as unknown as Surface}>
        <TooltipProvider>
          <ThreadLine
            thread={{ id: 'cs_1', done: false, keep: false, proposals: [], ...over } as unknown as ThreadView}
            working={working}
            menu={() => []}
            onDone={onDone}
          />
        </TooltipProvider>
      </SurfaceContext.Provider>,
    ),
  )
const names = () => [...el.querySelectorAll('button')].map((b) => b.getAttribute('aria-label') ?? b.textContent)
const press = (name: string) => act(() => [...el.querySelectorAll('button')].find((b) => b.textContent?.startsWith(name))!.click())

describe('ThreadLine', () => {
  it('at rest: Done, then Keep in list, Copy link and the menu', () => {
    draw()
    expect(names()).toEqual(['Done⌘E', 'Keep in list', 'Copy link', 'More'])
    press('Done')
    expect(onDone).toHaveBeenCalledOnce()
    press('Keep')
    expect(surface.keep).toHaveBeenCalledWith('cs_1', true)
    press('Copy')
    expect(surface.copyLink).toHaveBeenCalledWith({ thread: 'cs_1' })
  })

  it('finished, says the agent: the same one Done, not filled, with a word of why', () => {
    draw({ proposals: [{ id: 'prp_1', type: 'done' }] as unknown as ThreadView['proposals'] })
    expect(names()).toEqual(['Done⌘E', 'Keep in list', 'Copy link', 'More'])
    expect(el.querySelector('button')!.dataset.variant).toBe('ghost')
    expect(el.textContent).toContain('The agent thinks this is finished')
  })

  it('working: the word first, then Stop, and no Done', () => {
    draw({}, true)
    expect(names()).toEqual(['Stop', 'Keep in list', 'Copy link', 'More'])
    expect(el.textContent).toMatch(/^Working/)
    press('Stop')
    expect(surface.stop).toHaveBeenCalledWith('cs_1')
  })

  it('done: Bring back in its place', () => {
    draw({ done: true })
    expect(names()).toEqual(['Bring back', 'Copy link', 'More'])
    press('Bring back')
    expect(surface.reopen).toHaveBeenCalledWith('cs_1')
  })
})
