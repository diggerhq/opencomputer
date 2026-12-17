import { describe, expect, it } from 'vitest'
import type { Row } from '@opencomputer/sdk/computer'
import { AREA, fixture, ME } from '../areas-fixture'
import { sessionsFixture } from '../sessions-fixture'
import { applyDelta, buildIndex, emptyAreaRows } from './area-rows'
import { countLines, filterLines, filterOf, groupByDay, ranText, sessionLines, stateOf, summaryOf } from './session-lines'
import { parseLocation, printLocation } from './location'

// A Wednesday at 14:20, local time, as the other tests of the fixture use.
const NOW = new Date(2026, 11, 16, 14, 20).getTime()

function lines(doing: Record<string, string> = {}) {
  const base = fixture(NOW)
  const all: Row[] = [...base, ...sessionsFixture(NOW, base)]
  const rows = applyDelta(emptyAreaRows(), { put: all })
  const ix = buildIndex(rows, ME)
  return { rows, list: sessionLines(rows, ix, NOW, doing) }
}

describe('the in-depth view of sessions', () => {
  it('holds every session once, about forty, with the running sub-agents', () => {
    const { rows, list } = lines()
    const sessions = list.filter((l) => l.part !== 'subagent')
    expect(sessions).toHaveLength(rows.session.size)
    expect(new Set(sessions.map((l) => l.key)).size).toBe(rows.session.size)
    expect(rows.session.size).toBeGreaterThanOrEqual(38)
    expect(list.filter((l) => l.part === 'subagent').map((l) => l.key)).toEqual(expect.arrayContaining(['cs_coldstart~sa_coldstart_faults']))
  })

  it('nests helpers and sub-agents under their session, right after it', () => {
    const { list } = lines()
    const at = list.findIndex((l) => l.key === 'cs_coldstart')
    const under = list.slice(at + 1, at + 1 + list[at].nested)
    expect(under.map((l) => l.key)).toEqual(['cs_coldstart_h3', 'cs_coldstart_h2', 'cs_coldstart_h1', 'cs_coldstart~sa_coldstart_faults'])
    expect(under.every((l) => l.depth === 1 && l.parent === 'cs_coldstart' && l.root === 'cs_coldstart')).toBe(true)
  })

  it('derives each state, and names an area session as the area itself', () => {
    const { list } = lines()
    const of = (k: string) => list.find((l) => l.key === k)!
    expect(of('cs_coldstart').state).toBe('running')
    expect(of('cs_coldstart_h2').state).toBe('stuck')
    expect(of('cs_enrich').state).toBe('failed')
    expect(of('cs_enrich').line).toMatch(/401/)
    expect(of('cs_invoicepdf').state).toBe('asking')
    expect(of('cs_invoicepdf').line).toBe('Run the November backfill against the billing replica')
    expect(of('cs_enrich_h1').state).toBe('stopped')
    expect(of('cs_dunning').state).toBe('idle')
    // Idle, with an ask of the organization open: it waits on the answer.
    expect(of('cs_pricing').state).toBe('asking')
    expect(of('cs_pricing').line).toMatch(/pricing page/i)
    expect(of('cs_gtm').title).toBe('GTM, the area itself')
    expect(of('cs_gtm_h1').area).toBe(AREA.gtm)
  })

  it('shows what a running session is doing as its last line', () => {
    const { list } = lines({ cs_webhooks: 'Read `retry.ts`' })
    expect(list.find((l) => l.key === 'cs_webhooks')!.line).toBe('Read `retry.ts`')
  })

  it('puts the newest trees first and groups them by day', () => {
    const { list } = lines()
    const days = groupByDay(list, NOW)
    expect(days[0].label).toBe('Today')
    expect(days[1].label).toBe('Yesterday')
    expect(days.map((d) => d.days)).toEqual([...days.map((d) => d.days)].sort((a, b) => a - b))
    // A tree is never split across two days.
    const roots = days.flatMap((d) => [...new Set(d.lines.map((l) => l.root))])
    expect(new Set(roots).size).toBe(roots.length)
  })

  it('filters by area, work, state and time, keeping the rows above a match', () => {
    const { list } = lines()
    const billing = filterLines(list, { area: AREA.billing }, NOW)
    expect(billing.length).toBeGreaterThan(5)
    expect(billing.every((l) => l.area === AREA.billing)).toBe(true)
    expect(filterLines(list, { work: 'wk_webhooks' }, NOW).map((l) => l.key)).toEqual(['cs_webhooks', 'cs_webhooks_h2', 'cs_webhooks_h1'])
    const stuck = filterLines(list, { state: 'stuck' }, NOW)
    expect(stuck.map((l) => [l.key, l.match])).toEqual([
      ['cs_coldstart', false],
      ['cs_coldstart_h2', true],
    ])
    const hour = filterLines(list, { since: '1h' }, NOW)
    expect(hour.filter((l) => l.match).every((l) => l.last >= NOW - 3_600_000)).toBe(true)
    expect(countLines(stuck).state.stuck).toBe(1)
    expect(countLines(stuck).sessions + countLines(stuck).helpers).toBe(1)
  })

  it('counts the states as one line, and says how long each ran', () => {
    const { list } = lines()
    const c = countLines(list)
    expect(summaryOf(c)).toMatch(/^\d+ running · 1 stuck · \d+ need an answer · 1 failed · \d+ idle · 2 stopped$/)
    expect(ranText({ started: NOW - 42_000, ended: NOW }, NOW)).toBe('42s')
    expect(ranText({ started: NOW - 248_000, ended: null }, NOW)).toBe('4m 08s')
    expect(ranText({ started: NOW - 8_040_000, ended: NOW }, NOW)).toBe('2h 14m')
    expect(ranText({ started: NOW - 3 * 86_400_000 - 4 * 3_600_000, ended: NOW }, NOW)).toBe('3d 4h')
  })

  it('keeps known filters in the address and drops the rest', () => {
    expect(filterOf({ area: 'ar_gtm', state: 'nope', since: '7d' })).toEqual({ area: 'ar_gtm', since: '7d' })
    const loc = { screen: 'sessions' as const, filter: { area: 'ar_gtm', state: 'stuck', since: 'today' }, session: 'cs_gtm' }
    expect(printLocation(loc)).toBe('/sessions/cs_gtm?area=ar_gtm&is=stuck&since=today')
    expect(parseLocation('/sessions/cs_gtm', '?area=ar_gtm&is=stuck&since=today')).toEqual(loc)
  })

  it('reads a session that is waiting on the person as asking, before anything else', () => {
    const { rows } = lines()
    const s = rows.session.get('cs_invoicepdf')!
    expect(stateOf({ ...s, status: 'running' }, NOW)).toBe('asking')
  })
})
