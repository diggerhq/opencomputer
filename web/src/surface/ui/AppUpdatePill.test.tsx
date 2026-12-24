// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { SurfaceContext } from '../hooks'
import { desktopHost, type Bridge } from '../host-desktop'
import type { AppUpdate } from '../host'
import type { Surface } from '../store/surface-store'
import { AppUpdatePill } from './AppUpdatePill'

const up = (over: Partial<AppUpdate> = {}): AppUpdate => ({
  version: '0.6.0',
  by: 'restart',
  behind: null,
  ...over,
})

it('shows once the shell says so, restarts once, and offers it again if that failed', () => {
  let tell: Parameters<Bridge['on']>[0] = () => {}
  const send = vi.fn()
  const host = desktopHost({
    send,
    on: (cb) => void (tell = cb),
    host: {
      platform: 'desktop',
      api: 2,
      principal: { org: 'o', subject: 's' },
    },
  })
  const el = document.createElement('div')
  const root = createRoot(el)
  act(() =>
    root.render(
      <SurfaceContext.Provider value={{ host } as unknown as Surface}>
        <AppUpdatePill />
      </SurfaceContext.Provider>,
    ),
  )
  expect(el.textContent).toBe('')
  act(() => tell({ t: 'update', update: up({ behind: 2 }) }))
  expect(el.textContent).toBe('Restart to update · 2 behind')
  const button = () => el.querySelector('button')!
  act(() => button().click())
  act(() => button().click())
  expect(send.mock.calls).toEqual([[{ t: 'update.install' }]])
  expect(button().textContent).toBe('Restarting…')
  act(() => tell({ t: 'update', update: up({ behind: 3 }) }))
  expect(button().textContent).toBe('Restart to update · 3 behind')
  act(() => tell({ t: 'update', update: up({ behind: 1 }) }))
  expect(button().textContent).toBe('Restart to update')
  act(() => tell({ t: 'update', update: up({ by: 'download' }) }))
  expect(button().textContent).toBe('Download update')
  act(() => root.unmount())
})
