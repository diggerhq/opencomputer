import { describe, expect, it, vi } from 'vitest'
import { askedUi, chooseUi, uiOf, UI_PREF, withoutAsk } from './work-ui'

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status })
const pref = (value: unknown, key = UI_PREF) => ({
  kind: 'pref',
  id: key,
  version: 1,
  member: 'usr_a',
  key,
  value,
})

// A server holding one person's prefs: the two requests the choice makes.
function server(o: { rows?: unknown[]; put?: number; feed?: number } = {}) {
  const rows = [...(o.rows ?? [])]
  const calls: string[] = []
  const fetch = vi.fn((url: string, init?: RequestInit) => {
    calls.push(`${init?.method ?? 'GET'} ${url}`)
    if (init?.method === 'PUT') {
      if (o.put && o.put !== 200) return Promise.resolve(json({}, o.put))
      const key = decodeURIComponent(url.split('/work/prefs/')[1])
      const { value } = JSON.parse(init.body as string) as { value: unknown }
      const at = rows.findIndex((r) => (r as { key?: string }).key === key)
      if (at >= 0) rows.splice(at, 1)
      rows.push(pref(value, key))
      return Promise.resolve(json({ ok: true }))
    }
    if (o.feed && o.feed !== 200) return Promise.resolve(json({}, o.feed))
    return Promise.resolve(json({ org: 'org_a', subject: 'usr_a', rows }))
  })
  return { fetch: fetch as unknown as typeof globalThis.fetch, calls, rows }
}

describe('the work app a person gets (work 174, 4.2)', () => {
  it('is the old one with no pref, an unknown value, or another key', () => {
    expect(uiOf([])).toBe('tracks')
    expect(uiOf(undefined)).toBe('tracks')
    expect(uiOf([pref('things', 'theme')])).toBe('tracks')
    expect(uiOf([pref(true)])).toBe('tracks')
    expect(uiOf([pref('new')])).toBe('tracks')
    expect(uiOf([pref('tracks')])).toBe('tracks')
  })

  it('is the new one only when the pref says things', () => {
    expect(uiOf([pref('dark', 'theme'), pref('things')])).toBe('things')
  })

  it('reads the pref and nothing else when the address asks for nothing', async () => {
    const none = server()
    expect(await chooseUi({ search: '', fetch: none.fetch })).toBe('tracks')
    expect(none.calls).toEqual([
      'GET /api/managed-agents/computer/feed?kinds=pref',
    ])
    const set = server({ rows: [pref('things')] })
    expect(await chooseUi({ search: '?r=res_1', fetch: set.fetch })).toBe(
      'things',
    )
    expect(set.calls).toHaveLength(1)
  })

  it('?ui=things sets the pref, and the next load without it stays new', async () => {
    const s = server()
    expect(await chooseUi({ search: '?ui=things', fetch: s.fetch })).toBe(
      'things',
    )
    expect(s.calls).toEqual([
      `PUT /api/managed-agents/computer/work/prefs/${UI_PREF}`,
    ])
    expect(await chooseUi({ search: '', fetch: s.fetch })).toBe('things')
  })

  it('?ui=tracks goes back, and stays back', async () => {
    const s = server({ rows: [pref('things')] })
    expect(await chooseUi({ search: '?ui=tracks', fetch: s.fetch })).toBe(
      'tracks',
    )
    expect(await chooseUi({ search: '', fetch: s.fetch })).toBe('tracks')
    expect(s.rows).toEqual([pref('tracks')])
  })

  it('a value the address may not ask for changes nothing', async () => {
    const s = server({ rows: [pref('things')] })
    expect(askedUi('?ui=inspect')).toBeNull()
    expect(await chooseUi({ search: '?ui=inspect', fetch: s.fetch })).toBe(
      'things',
    )
    expect(s.calls.some((c) => c.startsWith('PUT'))).toBe(false)
  })

  it('a pref that could not be written leaves the stored one deciding', async () => {
    const s = server({ put: 503 })
    expect(await chooseUi({ search: '?ui=things', fetch: s.fetch })).toBe(
      'tracks',
    )
  })

  it('is the old one when signed out, refused, or offline', async () => {
    for (const feed of [401, 404, 500])
      expect(
        await chooseUi({
          search: '',
          fetch: server({ rows: [pref('things')], feed }).fetch,
        }),
      ).toBe('tracks')
    const offline = (() =>
      Promise.reject(new TypeError('offline'))) as unknown as typeof fetch
    expect(await chooseUi({ search: '?ui=things', fetch: offline })).toBe(
      'tracks',
    )
  })

  it('over recorded data only the address decides, and no request is made', async () => {
    const s = server({ rows: [pref('things')] })
    expect(
      await chooseUi({ search: '?fake', fetch: s.fetch, demo: true }),
    ).toBe('tracks')
    expect(
      await chooseUi({ search: '?fake&ui=things', fetch: s.fetch, demo: true }),
    ).toBe('things')
    expect(s.calls).toEqual([])
  })

  it('takes ?ui= off the address and keeps the rest', () => {
    expect(withoutAsk('/computer/work', '?ui=things')).toBe('/computer/work')
    expect(withoutAsk('/computer/work/t/cs_1', '?ui=tracks&r=res_1&at=4')).toBe(
      '/computer/work/t/cs_1?r=res_1&at=4',
    )
  })
})
