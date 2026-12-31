// @vitest-environment happy-dom
// Work 194: a thread's address in a message is drawn as that thread, by its name now, and opens it at its place.

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createStore } from 'zustand'
import type { SessionRow } from '@opencomputer/sdk/computer'
import { SurfaceContext } from '../hooks'
import { emptyRows } from '../store/rows'
import type { State } from '../store/surface-state'
import type { Surface } from '../store/surface-store'
import { ThreadLink } from './ThreadLink'

let root: Root
let el: HTMLDivElement
const openThread = vi.fn()
beforeEach(() => {
  el = document.createElement('div')
  document.body.append(el)
  root = createRoot(el)
  openThread.mockClear()
})
afterEach(() => {
  act(() => root.unmount())
  el.remove()
})

const row = { kind: 'session', id: 'cs_1', version: 1, title: 'Its name now', status: 'idle', lastSeq: 0, asks: [], blocked: false, inbox: [], owner: { kind: 'member', id: 'usr_me' }, origin: {}, settings: {}, parentSession: null, position: 1, doneAt: null, earlierAt: null } as unknown as SessionRow
function draw(id: string, platform: 'web' | 'mobile' = 'web') {
  const rows = { ...emptyRows(), session: new Map([['cs_1', row]]) }
  const store = createStore(() => ({ rows, me: 'usr_me' }) as unknown as State)
  const surface = { store, openThread, linkOf: () => 'https://x/t/cs_1', host: { platform } } as unknown as Surface
  act(() =>
    root.render(
      <SurfaceContext.Provider value={surface}>
        <ThreadLink id={id} at={6} q="open it" plain={<a href="https://x/t/cs_2">as written</a>} />
      </SurfaceContext.Provider>,
    ),
  )
}

it("says the thread's name and opens it at the passage", () => {
  draw('cs_1')
  const a = el.querySelector('a')!
  expect(a.textContent).toBe('Its name now')
  act(() => a.click())
  expect(openThread).toHaveBeenCalledWith('cs_1', { at: 6, call: null, q: 'open it' })
})

it('leaves a thread the reader does not have as it was written', () => {
  draw('cs_2')
  expect(el.textContent).toBe('as written')
})

it('opens a thread the reader does not have in the app, not the system browser', () => {
  draw('cs_2', 'mobile')
  const a = el.querySelector('a')!
  expect(a.textContent).toBe('as written')
  act(() => a.click())
  expect(openThread).toHaveBeenCalledWith('cs_2', { at: 6, call: null, q: 'open it' })
})

it('leaves it to the browser on the web', () => {
  draw('cs_2')
  const click = new MouseEvent('click', { bubbles: true, cancelable: true })
  act(() => void el.querySelector('a')!.dispatchEvent(click))
  expect(openThread).not.toHaveBeenCalled()
})
