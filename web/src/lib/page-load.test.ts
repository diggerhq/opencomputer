import { describe, expect, it } from 'vitest'
import { requestOf } from './page-load'

const APP = 'https://app.test'
const API = `${APP}/api/managed-agents/computer`
const ENTRY = `${APP}/assets/index-abc.js`
const of = (address: string, session?: string) =>
  requestOf(address, ENTRY, session)

describe('requestOf', () => {
  it('names the requests a load waits for', () => {
    expect(of(ENTRY)).toBe('script')
    expect(of(`${APP}/api/dashboard/me`)).toBe('me')
    expect(of(`${API}/feed?after=3&kinds=session%2Cpref&things=1`)).toBe('feed')
    expect(of(`${API}/feed?kinds=pref&things=1`)).toBe('principal')
    expect(of(`${API}/sessions/cs_1/events?limit=50`, 'cs_1')).toBe('events')
  })

  it("leaves out any other, another thread's among them", () => {
    expect(of(`${API}/sessions/cs_2/events`, 'cs_1')).toBeNull()
    expect(of(`${API}/sessions/cs_2/events`)).toBeNull()
    expect(of(`${APP}/assets/Work-abc.js`)).toBeNull()
    expect(of('https://fonts.test/a.woff2')).toBeNull()
  })
})
