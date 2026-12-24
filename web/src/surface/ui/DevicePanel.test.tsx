// @vitest-environment happy-dom
// The Device tab (DevicePanel): which of a thread's devices it shows (the live
// one started last, so a Mac started after an iPhone takes the tab), how a Mac
// is named, and switching between live devices.

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ResultRow } from '@opencomputer/sdk/computer'
import { SurfaceContext } from '../hooks'
import type { Surface } from '../store/surface-store'
import { DevicePanel } from './DevicePanel'
import { deviceOf } from './device-meta'

vi.mock('./DeviceScreen', () => ({
  default: ({ url }: { url: string }) => <div data-screen={url} />,
}))

const dev = (id: string, platform: string, meta: Record<string, unknown> = {}): ResultRow =>
  ({
    kind: 'result', id, version: 1, sessionId: 'cs_1', type: 'device', ref: `${platform}_${id}`,
    title: platform === 'macos' ? 'Mac · Notes' : 'iPhone · Greeter', state: null, stateAt: null, pull: null,
    meta: { provider: 'limrun', platform, state: 'ready', startedAt: 1, stream: { url: `wss://${platform}`, token: 't' }, ...meta },
  })

let root: Root
let el: HTMLDivElement
beforeEach(() => {
  el = document.createElement('div')
  document.body.append(el)
  root = createRoot(el)
})
afterEach(() => {
  act(() => root.unmount())
  el.remove()
})

async function draw(results: ResultRow[]) {
  // Async: the lazy DeviceScreen resolves.
  await act(async () => {
    await Promise.resolve()
    root.render(
      <SurfaceContext.Provider value={{ stopDevice: vi.fn(), openResult: vi.fn() } as unknown as Surface}>
        <DevicePanel device={deviceOf(results)!} results={results} />
      </SurfaceContext.Provider>,
    )
  })
}
const screen = () => el.querySelector('[data-screen]')?.getAttribute('data-screen')

describe('deviceOf', () => {
  it('is the live device started last, else the last one', () => {
    const phone = dev('res_1', 'ios', { startedAt: 10 })
    const mac = dev('res_2', 'macos', { startedAt: 20 })
    expect(deviceOf([phone, mac])?.id).toBe('res_2')
    // The iPhone's result written again later (an update) does not take the tab back.
    expect(deviceOf([mac, phone])?.id).toBe('res_2')
    expect(deviceOf([phone, dev('res_2', 'macos', { state: 'ended' })])?.id).toBe('res_1')
    expect(deviceOf([dev('res_1', 'ios', { state: 'ended' }), dev('res_2', 'macos', { state: 'ended' })])?.id).toBe('res_2')
    expect(deviceOf([])).toBeUndefined()
  })
})

describe('the Device tab', () => {
  it('shows a Mac started after an iPhone, named a Mac, and switches to the iPhone', async () => {
    await draw([dev('res_1', 'ios', { startedAt: 10 }), dev('res_2', 'macos', { startedAt: 20 })])
    await act(async () => {})
    expect(screen()).toBe('wss://macos')
    expect(el.textContent).toContain('Mac (macOS virtual machine)')
    const buttons = [...el.querySelectorAll('[data-device-switch] button')]
    expect(buttons.map((b) => b.textContent)).toEqual(['Mac', 'iPhone'])
    act(() => (buttons[1] as HTMLButtonElement).click())
    expect(screen()).toBe('wss://ios')
    expect(el.textContent).toContain('iOS simulator')
  })

  it('offers no switch with one live device', async () => {
    await draw([dev('res_1', 'ios', { state: 'ended' }), dev('res_2', 'macos')])
    await act(async () => {})
    expect(screen()).toBe('wss://macos')
    expect(el.querySelector('[data-device-switch]')).toBeNull()
  })
})
