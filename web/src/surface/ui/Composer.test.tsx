// @vitest-environment happy-dom
// The box on a phone, whose one button sends and, while the agent works, stops it.

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createStore } from 'zustand'
import { SurfaceContext } from '../hooks'
import { PhoneContext } from '../phone/context'
import type { State } from '../store/surface-state'
import type { Surface } from '../store/surface-store'
import { Composer } from './Composer'

const KEY = 't:cs_1'
let root: Root
let el: HTMLDivElement
// Only ever later, as the page's own clock is.
let now = 10_000

beforeEach(() => {
  now += 10_000
  vi.spyOn(performance, 'now').mockImplementation(() => now)
  el = document.createElement('div')
  document.body.append(el)
  root = createRoot(el)
})
afterEach(() => {
  act(() => root.unmount())
  el.remove()
  vi.restoreAllMocks()
})

function draw(draft: string) {
  const store = createStore(() => ({ drafts: { [KEY]: draft }, draftAttachments: {}, attachments: [], canAttach: false }) as unknown as State)
  const setDraft = (key: string, text: string) => store.setState({ drafts: { [key]: text } })
  const onSend = vi.fn(() => setDraft(KEY, ''))
  const onStop = vi.fn()
  act(() =>
    root.render(
      <SurfaceContext.Provider value={{ store, setDraft, get: store.getState } as unknown as Surface}>
        <PhoneContext.Provider value={true}>
          <Composer draftKey={KEY} placeholder="Reply" onSend={onSend} onStop={onStop} />
        </PhoneContext.Provider>
      </SurfaceContext.Provider>,
    ),
  )
  const button = () => el.querySelector<HTMLButtonElement>('button[aria-label="Send"], button[aria-label="Stop"]')!
  return { onSend, onStop, button, tap: () => act(() => button().click()) }
}

describe("a phone's Send", () => {
  it('is Stop once the box is empty, and a second tap of the same press does not stop the agent', () => {
    const { onSend, onStop, button, tap } = draw('and the tests')
    expect(button().getAttribute('aria-label')).toBe('Send')
    tap()
    expect(onSend).toHaveBeenCalledWith('and the tests', { meta: false })
    expect(button().getAttribute('aria-label')).toBe('Stop')
    now += 300
    tap()
    expect(onStop).not.toHaveBeenCalled()
    now += 500
    tap()
    expect(onStop).toHaveBeenCalledOnce()
    expect(onSend).toHaveBeenCalledOnce()
  })

  it('stops at the first tap when nothing was just sent', () => {
    const { onStop, tap } = draw('')
    tap()
    expect(onStop).toHaveBeenCalledOnce()
  })
})
