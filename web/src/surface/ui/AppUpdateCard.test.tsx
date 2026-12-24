// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { SurfaceContext } from '../hooks'
import { desktopHost, type Bridge } from '../host-desktop'
import type { AppUpdate } from '../host'
import type { Surface } from '../store/surface-store'
import { missing } from './app-update'
import { AppUpdateCard } from './AppUpdateCard'

const now = Date.parse('2026-12-24T12:00:00Z')
const up = (over: Partial<AppUpdate> = {}): AppUpdate => ({
  version: '0.6.0',
  by: 'restart',
  behind: null,
  since: null,
  ...over,
})

it('says how far behind, else how long it has been out, else which it is', () => {
  expect(missing(up({ behind: 3, since: '2026-12-01T00:00:00Z' }), now)).toBe(
    'You’re 3 versions behind',
  )
  expect(missing(up({ behind: 1, since: '2026-12-20T12:00:00Z' }), now)).toBe(
    'Version 0.6.0 has been out 4 days',
  )
  expect(missing(up({ behind: 1, since: '2026-12-24T11:00:00Z' }), now)).toBe(
    'Version 0.6.0 is out',
  )
  expect(missing(up(), now)).toBe('Version 0.6.0 is out')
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
        <AppUpdateCard />
      </SurfaceContext.Provider>,
    ),
  )
  expect(el.textContent).toBe('')
  act(() => tell({ t: 'update', update: up({ behind: 2 }) }))
  expect(el.textContent).toContain('You’re 2 versions behind')
  const button = () => el.querySelector('button')!
  act(() => button().click())
  act(() => button().click())
  expect(send.mock.calls).toEqual([[{ t: 'update.install' }]])
  expect(button().textContent).toBe('Restarting…')
  act(() => tell({ t: 'update', update: up({ behind: 3 }) }))
  expect(button().textContent).toBe('Restart to update')
  act(() => root.unmount())
})
