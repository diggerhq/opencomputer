// @vitest-environment happy-dom
// What waits on a phone before it goes (work 195): sent once, five seconds after the tap or when the
// page is left; not at all when undone.

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createStore } from 'zustand'
import type { NeedRow, ResultRow } from '@opencomputer/sdk/computer'
import { SurfaceContext } from './hooks'
import { useAnswerNeed, useHeld, useMerge, useMergeable } from './held'
import { PhoneContext } from './phone/context'
import type { Surface } from './store/surface-store'

const need = { kind: 'need', id: 'need_1', sessionId: 'cs_1', options: [{ label: 'Ship it' }, { label: 'Wait' }] } as unknown as NeedRow
const pull = {
  kind: 'result',
  id: 'res_1',
  sessionId: 'cs_1',
  type: 'pr',
  ref: 'https://github.com/o/r/pull/7',
  state: 'open',
  pull: { head: 'a'.repeat(40) },
} as unknown as ResultRow

let root: Root
let el: HTMLDivElement
let toasts: { text: string; undo?: () => void }[]
let surface: Record<'answerNeed' | 'merge' | 'setDraft', ReturnType<typeof vi.fn>>
type Held = { answer: ReturnType<typeof useAnswerNeed>; merge: ReturnType<typeof useMerge>; mergeable: boolean }
let on: Held

function Probe({ see }: { see: (h: Held) => void }) {
  see({ answer: useAnswerNeed(), merge: useMerge(), mergeable: useMergeable(pull) })
  return null
}
function draw(phone: boolean) {
  const value = { ...surface, store: createStore(() => ({})), host: {}, toast: (t: { text: string }) => void toasts.push(t) }
  act(() =>
    root.render(
      <SurfaceContext.Provider value={value as unknown as Surface}>
        <PhoneContext.Provider value={phone}>
          <Probe see={(h) => (on = h)} />
        </PhoneContext.Provider>
      </SurfaceContext.Provider>,
    ),
  )
}
const wait = (ms: number) => act(() => void vi.advanceTimersByTime(ms))

beforeEach(() => {
  vi.useFakeTimers()
  toasts = []
  surface = { answerNeed: vi.fn(), merge: vi.fn(), setDraft: vi.fn() }
  el = document.createElement('div')
  root = createRoot(el)
  draw(true)
})
afterEach(() => {
  act(() => void vi.runAllTimers())
  act(() => root.unmount())
  vi.useRealTimers()
})

describe('an answer', () => {
  it('goes five seconds after the tap, once, and is off the screen until then', () => {
    act(() => on.answer(need, { option: 0 }))
    act(() => on.answer(need, { option: 1 }))
    expect(toasts.map((t) => t.text)).toEqual(['Answered: Ship it'])
    expect(useHeld.getState().held).toEqual(['need:need_1'])
    wait(4999)
    expect(surface.answerNeed).not.toHaveBeenCalled()
    wait(1)
    expect(surface.answerNeed.mock.calls).toEqual([['need_1', { option: 0 }]])
    expect(useHeld.getState().held).toEqual([])
  })

  it('undone, never goes, and its words are in their box again', () => {
    act(() => on.answer(need, { text: 'Not before Monday', box: 'need:need_1' }))
    act(() => toasts[0].undo!())
    expect(useHeld.getState().held).toEqual([])
    expect(surface.setDraft).toHaveBeenCalledWith('need:need_1', 'Not before Monday')
    wait(10_000)
    expect(surface.answerNeed).not.toHaveBeenCalled()
  })

  it('cannot be undone once it went', () => {
    act(() => on.answer(need, { text: 'Yes', box: 't:cs_1' }))
    wait(5000)
    act(() => toasts[0].undo!())
    expect(surface.setDraft).not.toHaveBeenCalled()
    expect(surface.answerNeed.mock.calls).toEqual([['need_1', { text: 'Yes' }, 't:cs_1']])
  })

  it('goes at once when the page is left, and not again after', () => {
    act(() => on.answer(need, { option: 0 }))
    act(() => void window.dispatchEvent(new Event('pagehide')))
    expect(surface.answerNeed).toHaveBeenCalledOnce()
    wait(10_000)
    expect(surface.answerNeed).toHaveBeenCalledOnce()
  })
})

describe('a merge', () => {
  it('waits on a phone, is not offered twice, and merges the commit that was on the screen', () => {
    act(() => on.merge(pull))
    expect(toasts.map((t) => t.text)).toEqual(['Merging #7'])
    expect(on.mergeable).toBe(false)
    wait(5000)
    expect(surface.merge.mock.calls).toEqual([['res_1', 'a'.repeat(40)]])
  })

  it('undone, merges nothing and is offered again', () => {
    act(() => on.merge(pull))
    act(() => toasts[0].undo!())
    wait(10_000)
    expect(surface.merge).not.toHaveBeenCalled()
    expect(on.mergeable).toBe(true)
  })

  it('is one click on the wide layout', () => {
    draw(false)
    act(() => on.merge(pull))
    expect(surface.merge.mock.calls).toEqual([['res_1']])
    expect(toasts).toEqual([])
  })
})
