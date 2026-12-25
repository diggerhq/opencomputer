// @vitest-environment happy-dom
// The ⌘K box (work 193): what Enter does, before and after the server has answered.

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createStore, type StoreApi } from 'zustand/vanilla'
import { TooltipProvider } from '@/components/ui/tooltip'
import { SurfaceContext } from '../hooks'
import type { SessionRow } from '@opencomputer/sdk/computer'
import { Draft, emptyRows } from '../store/rows'
import type { Surface } from '../store/surface-store'
import { Palette } from './Palette'

const session = (id: string, title: string) => ({ kind: 'session', id, title, role: null, lastActiveAt: '2026-11-26T00:00:00Z' })
const pull = { kind: 'result', id: 'res_1', type: 'pr', ref: 'https://github.com/acme/app/pull/318', title: 'Key the cache', sessionId: 'cs_1' }

const CAPS = { models: [{ id: 'opus', name: 'Opus', default: true, efforts: ['low', 'medium'] }, { id: 'haiku', name: 'Haiku', efforts: [] }] }

let root: Root
let store: StoreApi<Record<string, unknown>>
let answer: (rows: unknown[]) => void
let fail: () => void
const calls = { search: vi.fn(), start: vi.fn(), openThread: vi.fn(), openResult: vi.fn(), toast: vi.fn() }

const field = () => document.querySelector('textarea')!
const options = () => [...document.querySelectorAll('[role=option]')].map((o) => o.textContent.replace(/↩|⌘/g, ''))
const tools = () => document.querySelectorAll('[aria-label="Attach files"], [data-slot=select-trigger]').length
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
    loc: { thread: null },
  }))
  const surface = {
    ...calls,
    store,
    get: store.getState,
    under: () => ({ open: [], done: [] }),
    setDraft: (_: string, text: string) => store.setState({ drafts: { pal: text } }),
    capabilities: () => Promise.resolve(CAPS),
    setPalette: (palette: boolean) => store.setState({ palette }),
  }
  const el = document.createElement('div')
  document.body.append(el)
  root = createRoot(el)
  await settle(() => root.render(
      <QueryClientProvider client={new QueryClient()}>
        <TooltipProvider>
          <SurfaceContext value={surface as unknown as Surface}>
            <Palette />
          </SurfaceContext>
        </TooltipProvider>
      </QueryClientProvider>,
    ))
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
    expect(calls.start).toHaveBeenCalledWith('billing', { open: true, draftKey: 'pal', parent: null, settings: {} })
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
    expect(calls.start).toHaveBeenCalledWith('billing', { open: false, draftKey: 'pal', parent: null, settings: {} })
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

  it('shows what a thread starts with only when Enter would start one', async () => {
    await type('billing')
    await settle(() => answer([session('cs_1', 'Billing')]))
    expect(tools()).toBe(0)
    press('ArrowDown')
    await settle(() => {})
    expect(tools()).toBe(3)
    press('ArrowUp')
    expect(tools()).toBe(0)
  })

  it('starts under the thread that is open behind, when it is theirs', async () => {
    const open = (id: string) => {
      const rows = new Draft(emptyRows())
      rows.set({ ...session('cs_9', 'Billing page'), status: 'idle', asks: [], inbox: [], owner: { id } } as unknown as SessionRow)
      act(() => store.setState({ loc: { thread: 'cs_9' }, rows: rows.done() }))
    }
    open('usr_other')
    await type('Look at why the build has been so slow since last week and fix it')
    expect(options()).toHaveLength(1)
    open('usr_me')
    expect(options()[1]).toBe('Start under Billing page')
    press('ArrowDown')
    press('Enter')
    expect(calls.start.mock.calls[0][1]).toMatchObject({ open: false, parent: 'cs_9' })
  })

  it('offers to open what it started', async () => {
    calls.start.mockReturnValue('cs_new')
    await type('Look at why the build has been so slow since last week and fix it')
    press('Enter')
    const [{ action }] = calls.toast.mock.calls[0] as [{ action: { run: () => void } }]
    action.run()
    expect(calls.openThread).toHaveBeenCalledWith('cs_new')
  })
})
