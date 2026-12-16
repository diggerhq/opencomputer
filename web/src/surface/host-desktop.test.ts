// @vitest-environment happy-dom
// The desktop app's host: links point at the web app, which the shell names.

import { describe, expect, it } from 'vitest'
import { type Bridge, desktopHost } from './host-desktop'
import { NOWHERE } from './host'

const host = (web?: string | null) =>
  desktopHost({
    send() {},
    on() {},
    host: { platform: 'desktop', principal: { org: 'o', subject: 'usr_me' }, web },
  } satisfies Bridge)

describe('desktopHost link', () => {
  it('is the web tab address of a thread or track', () => {
    const link = host('https://app.opencomputer.dev').link!
    expect(link({ ...NOWHERE, thread: 'cs_1' })).toBe('https://app.opencomputer.dev/computer/work/t/cs_1')
    expect(link({ ...NOWHERE, track: 'trk_1' })).toBe('https://app.opencomputer.dev/computer/work/k/trk_1')
  })

  it('is missing when the shell does not name the web app', () => {
    expect(host().link).toBeUndefined()
    expect(host(null).link).toBeUndefined()
  })
})
