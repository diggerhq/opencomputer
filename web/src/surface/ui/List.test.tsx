// @vitest-environment happy-dom
// With no bots, nothing else on a phone's first screen says that there can be one: the list does, and its "+" starts it.

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createStore } from 'zustand/vanilla'
import { TooltipProvider } from '@/components/ui/tooltip'
import type { SessionRow } from '@opencomputer/sdk/computer'
import { SurfaceContext } from '../hooks'
import { Draft, emptyRows } from '../store/rows'
import type { Surface } from '../store/surface-store'
import { List } from './List'

const LINE = 'A bot looks after something for you.'
const ROW = {
  kind: 'session', version: 1, status: 'idle', lastSeq: 0, asks: [], inbox: [], owner: { kind: 'member', id: 'usr_me' }, origin: {}, settings: {},
  parentSession: null, position: 1, lastActiveAt: '2026-11-26T00:00:00Z', doneAt: null, earlierAt: null,
}
let root: Root
let el: HTMLDivElement
const openStart = vi.fn()

function draw(...sessions: Partial<SessionRow>[]) {
  const rows = new Draft(emptyRows())
  for (const s of sessions)
    rows.set({ ...ROW, title: s.id, ...s } as SessionRow)
  const store = createStore(() => ({
    rows: rows.done(),
    loc: { thread: null },
    counts: { earlier: 0, done: 0 },
    openThings: {},
    finishedOpen: {},
    synced: true,
  }))
  act(() =>
    root.render(
      <TooltipProvider>
        <SurfaceContext value={{ store, get: store.getState, me: 'usr_me', openStart } as unknown as Surface}>
          <List />
        </SurfaceContext>
      </TooltipProvider>,
    ),
  )
}

beforeEach(() => {
  // The list draws the rows its height has room for.
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(800)
  el = document.createElement('div')
  document.body.append(el)
  root = createRoot(el)
})
afterEach(() => {
  act(() => root.unmount())
  el.remove()
  vi.restoreAllMocks()
})

it.each([
  ['nothing', [], true],
  ['a thread and no bot', [{ id: 'cs_1' }], true],
  ['a bot', [{ id: 'cs_1', bot: true }], false],
])('with %s in it, has the way to a new bot', (_, sessions, none) => {
  draw(...sessions)
  for (const s of sessions) expect(el.textContent).toContain(s.id)
  expect(el.textContent.includes(LINE)).toBe(none)
  const plus = el.querySelectorAll<HTMLElement>('[aria-label="New bot"]')
  expect(plus).toHaveLength(1)
  act(() => plus[0].click())
  expect(openStart).toHaveBeenLastCalledWith(true)
})
