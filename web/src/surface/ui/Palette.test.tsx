// @vitest-environment happy-dom
// The ⌘K box (work 193): what Enter does, before and after the server has answered.

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createStore, type StoreApi } from 'zustand/vanilla'
import { SurfaceContext } from '../hooks'
import { emptyRows } from '../store/rows'
import type { Surface } from '../store/surface-store'
import { Palette } from './Palette'

const session = (id: string, title: string) => ({ kind: 'session', id, title, role: null, lastActiveAt: '2026-11-26T00:00:00Z' })
const pull = { kind: 'result', id: 'res_1', type: 'pr', ref: 'https://github.com/acme/app/pull/318', title: 'Key the cache', sessionId: 'cs_1' }

let root: Root
let store: StoreApi<Record<string, unknown>>
let answer: (rows: unknown[]) => void
let fail: () => void
const calls = { search: vi.fn(), start: vi.fn(), openThread: vi.fn(), openResult: vi.fn(), toast: vi.fn() }

const field = () => document.querySelector('textarea')!
const options = () => [...document.querySelectorAll('[role=option]')].map((o) => o.textContent.replace(/↩|⌘/g, ''))
const picked = () => document.querySelector('[role=option][aria-selected=true]')!
const type = async (text: string) => {
  await act(async () => {
    store.setState({ drafts: { pal: text } })
    await vi.advanceTimersByTimeAsync(250)
  })
}
const settle = (f: () => void) =>
  act(async () => {
    f()
    await vi.advanceTimersByTimeAsync(0)
  })
const press = (key: string, more: KeyboardEventInit = {}) =>
  act(() => void field().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...more })))

beforeEach(async () => {
  vi.useFakeTimers()
  Object.values(calls).forEach((f) => f.mockReset())
  calls.search.mockImplementation(
    () =>
      new Promise((ok, no) => {
        answer = ok
        fail = () => no(new Error('offline'))
      }),
  )
  store = createStore(() => ({
    palette: true,
    drafts: {},
    draftAttachments: {},
    attachments: [],
    rows: emptyRows(),
    counts: { earlier: 0, done: 0 },
    me: 'usr_me',
  }))
  const surface = {
    ...calls,
    store,
    get: store.getState,
    under: () => ({ open: [], done: [] }),
    setDraft: (_: string, text: string) => store.setState({ drafts: { pal: text } }),
    setPalette: (palette: boolean) => store.setState({ palette }),
  }
  const el = document.createElement('div')
  document.body.append(el)
  root = createRoot(el)
  await settle(() => root.render(<SurfaceContext value={surface as unknown as Surface}><Palette /></SurfaceContext>))
})
afterEach(async () => {
  await settle(() => root.unmount())
  document.body.innerHTML = ''
  vi.useRealTimers()
})

describe('the ⌘K box', () => {
  it('opens the best hit on Enter, and starts on ⌘Enter', async () => {
    await type('billing')
    await settle(() => answer([session('cs_1', 'Billing'), session('cs_2', 'Billing page')]))
    expect(options()).toHaveLength(3)
    expect(picked().textContent).toContain('Billing')
    expect(field().getAttribute('aria-activedescendant')).toBe(picked().id)
    press('Enter', { metaKey: true })
    expect(calls.start).toHaveBeenCalledWith('billing', { open: true, draftKey: 'pal' })
    act(() => store.setState({ palette: true }))
    await type('billing')
    await settle(() => answer([session('cs_1', 'Billing')]))
    press('Enter')
    expect(calls.openThread).toHaveBeenCalledWith('cs_1')
  })

  it('goes down to starting, and shows a thread found by a former name', async () => {
    await type('billing')
    await settle(() => answer([session('cs_1', 'Invoices')]))
    expect(options()[0]).toContain('Invoices')
    press('ArrowDown')
    expect(picked().textContent).toContain('Start a thread')
    press('Enter')
    expect(calls.start).toHaveBeenCalledWith('billing', { open: false, draftKey: 'pal' })
  })

  it('opens a pull request found by its number', async () => {
    await type('#318')
    await settle(() => answer([pull]))
    press('Enter')
    expect(calls.openResult).toHaveBeenCalledWith(pull)
  })

  it('waits for the answer before Enter means anything', async () => {
    await type('billing')
    press('Enter')
    expect(calls.start).not.toHaveBeenCalled()
    await settle(() => answer([session('cs_1', 'Billing')]))
    expect(calls.openThread).toHaveBeenCalledWith('cs_1')
    expect(calls.start).not.toHaveBeenCalled()
  })

  it('starts when nothing is found or the server cannot be reached', async () => {
    await type('billing')
    press('Enter')
    await settle(() => fail())
    expect(calls.start).toHaveBeenCalledTimes(1)
    act(() => store.setState({ palette: true }))
    await type('zebra')
    await settle(() => answer([]))
    expect(document.querySelector('[role=status]')?.textContent).toBe('No thread or result by that name.')
  })

  it('does not search for a task, and Shift+Enter starts nothing', async () => {
    await type('Look at why the build has been so slow since last week and fix it')
    expect(calls.search).not.toHaveBeenCalled()
    press('Enter', { shiftKey: true })
    expect(calls.start).not.toHaveBeenCalled()
    press('Enter')
    expect(calls.start).toHaveBeenCalledTimes(1)
  })
})
