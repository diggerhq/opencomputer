import { describe, expect, it } from 'vitest'
import type { AskRow, Row } from '@opencomputer/sdk/computer'
import { AREA, fixture, ME } from '../areas-fixture'
import { applyDelta, buildIndex, emptyAreaRows } from './area-rows'
import { areaView, askButtons, askOutcome, needsView, workLine, workView, type WorkView } from './area-views'

// A Wednesday at 14:20, local time: every time of the fixture is set against it.
const NOW = new Date(2026, 11, 16, 14, 20).getTime()

function views(extra: Row[] = [], now = NOW) {
  const rows = applyDelta(emptyAreaRows(), { put: [...fixture(NOW), ...extra] })
  const ix = buildIndex(rows, ME)
  const v = { me: ME, now }
  const works = new Map<string, WorkView>()
  for (const w of rows.work.values()) works.set(w.id, workView(rows, ix, v, w))
  const area = (id: string) => areaView(rows, ix, v, rows.area.get(id)!, works)
  return { rows, ix, v, works, area, needs: needsView(rows, ix, v, works) }
}

describe('applyDelta', () => {
  it('keeps the higher version, and the same maps when nothing changed', () => {
    const rows = applyDelta(emptyAreaRows(), { put: fixture(NOW) })
    const gtm = rows.area.get(AREA.gtm)!
    expect(applyDelta(rows, { put: [{ ...gtm, version: 0, name: 'old' }] })).toBe(rows)
    const next = applyDelta(rows, { put: [{ ...gtm, version: 2, name: 'Go to market' }] })
    expect(next.area.get(AREA.gtm)?.name).toBe('Go to market')
    // Only the kind that changed is a new map.
    expect(next.work).toBe(rows.work)
    expect(next.area).not.toBe(rows.area)
    expect(applyDelta(next, { gone: [{ kind: 'area', id: AREA.gtm }] }).area.has(AREA.gtm)).toBe(false)
  })
})

describe('the state of a piece of work', () => {
  const { works } = views()
  const state = (id: string) => works.get(id)!.state

  it('shows every state the fixture holds', () => {
    expect(state('wk_partners')).toBe('working')
    expect(state('wk_pricing')).toBe('yours')
    expect(state('wk_outbound')).toBe('finished')
    expect(state('wk_enrich')).toBe('yours')
    expect(state('wk_launchpost')).toBe('asleep')
    expect(state('wk_teardown')).toBe('quiet')
    expect(state('wk_webinar')).toBe('resting')
    expect(state('wk_booth')).toBe('ended')
    expect(works.get('wk_casestudy')!.lapsed).toBe(true)
  })

  it('counts a harness ask of a session as needing the person', () => {
    const w = works.get('wk_invoicepdf')!
    expect(w.state).toBe('yours')
    expect(w.needs.map((n) => n.from)).toEqual(['session'])
    expect(workLine(w)).toBe('Run the November backfill against the billing replica')
  })

  it('writes the line and the right edge by state', () => {
    expect(workLine(works.get('wk_pricing')!)).toBe('Lead the pricing page with usage or with seats?')
    expect(workLine(works.get('wk_launchpost')!)).toBe('asleep · until legal signs off the two customer quotes')
    expect(workLine(works.get('wk_outbound')!)).toMatch(/^Five-email sequence is ready/)
    expect(works.get('wk_partners')!.right).toBe('16:00')
    expect(works.get('wk_teardown')!.right).toBe('quiet since Mon')
    expect(works.get('wk_teardown')!.late).toBe(true)
    expect(works.get('wk_launchpost')!.right).toBe('tomorrow 09:00')
    expect(works.get('wk_outbound')!.right).toBeNull()
  })

  it('marks working work late once its promised time has passed', () => {
    const later = views([], NOW + 2 * 3_600_000).works.get('wk_partners')!
    expect(later.state).toBe('working')
    expect(later.late).toBe(true)
    expect(later.right).toBe('late · said 16:00')
  })
})

describe('an area, where things stand', () => {
  it('holds the open work in order, without ended and lapsed work', () => {
    const gtm = views().area(AREA.gtm)
    expect(gtm.work.map((w) => w.work.id)).toEqual(['wk_partners', 'wk_pricing', 'wk_outbound', 'wk_enrich', 'wk_launchpost', 'wk_teardown', 'wk_webinar'])
    expect(gtm.foot).toMatchObject({ done: 1, lapsed: 1, decided: 2 })
    expect(gtm.live).toBe(true)
  })

  it("lists the asks for the person once: its work's and its own session's", () => {
    const gtm = views().area(AREA.gtm)
    expect(gtm.needs.map((n) => n.ask.id)).toEqual(['ask_gtm_referral', 'ask_enrich_failed', 'ask_pricing_metric'])
    expect(gtm.counts.needs).toBe(3)
  })

  it('counts what happened since the visit before this one', () => {
    const gtm = views().area(AREA.gtm)
    expect(gtm.since).toMatchObject({ finished: 1, made: 3, asked: 3, decided: 1 })
    expect(new Date(gtm.since!.at).getHours()).toBe(18)
  })

  it('tints work that changed since the person looked, and not work they have seen', () => {
    const gtm = views().area(AREA.gtm)
    const changed = gtm.work.filter((w) => w.changed).map((w) => w.work.id)
    expect(changed).toContain('wk_outbound')
    expect(changed).toContain('wk_pricing')
    // Seen an hour ago, last changed 72 minutes ago.
    expect(changed).not.toContain('wk_partners')
    expect(changed).not.toContain('wk_webinar')
  })

  it('no longer lists an ask once it is answered, and the work is no longer the person\'s', () => {
    const base = views()
    const ask = base.rows.ask.get('ask_pricing_metric') as AskRow
    const v = views([{ ...ask, version: 2, state: 'answered', answer: { choice: 'usage' }, answeredBy: ME, closedAt: new Date(NOW).toISOString() }])
    expect(v.area(AREA.gtm).counts.needs).toBe(2)
    expect(v.works.get('wk_pricing')!.state).not.toBe('yours')
    expect(v.needs.count).toBe(base.needs.count - 1)
    expect(v.needs.earlier.map((a) => a.id)).toContain('ask_pricing_metric')
  })
})

describe('"Needs you", across areas', () => {
  it('puts the asks that hold a running turn first, then the oldest', () => {
    const { needs } = views()
    expect(needs.needs[0].from).toBe('session')
    expect(needs.needs.map((n) => n.ask.id)).toEqual(['hask_invoicepdf_1', 'ask_hiring_salary', 'ask_gtm_referral', 'ask_enrich_failed', 'ask_pricing_metric', 'ask_webhooks_deploy'])
    expect(needs.count).toBe(6)
  })

  it('lists finished work not yet confirmed, and what was decided, newest first', () => {
    const { needs } = views()
    expect(needs.finished.map((w) => w.work.id)).toEqual(['wk_outbound', 'wk_hiring', 'wk_dunning'])
    expect(needs.decided.map((op) => op.id)).toEqual(['op_pricing_footer', 'op_webhooks_backoff', 'op_outbound_sender'])
  })

  it('holds under "Decided" only `work.decided` entries, and none that was reopened', () => {
    const base = views()
    const footer = base.rows.op.get('op_pricing_footer')!
    const tell = base.rows.op.get('op_gtm_tell')!
    expect(base.needs.decided.every((op) => String(op.name) === 'work.decided')).toBe(true)
    expect(base.needs.decided).not.toContain(tell)
    const v = views([{ ...footer, version: 2, undoneBy: 'op_x' }])
    expect(v.needs.decided.map((op) => op.id)).toEqual(['op_webhooks_backoff', 'op_outbound_sender'])
    expect(v.area(AREA.gtm).foot.decided).toBe(1)
  })
})

describe('the words of an ask', () => {
  const { rows } = views()
  const ask = (id: string) => rows.ask.get(id) as AskRow

  it('puts the recommended option first', () => {
    expect(askButtons(ask('ask_pricing_metric')).map((b) => b.label)).toEqual(['Usage', 'Seats', 'Both, side by side'])
    expect(askButtons(ask('ask_pricing_metric'))[0].recommended).toBe(true)
  })

  it("uses the product's own labels for its ask, the harmless one first", () => {
    expect(askButtons(ask('ask_enrich_failed')).map((b) => b.label)).toEqual(['Retry', 'Leave', 'Drop'])
    expect(askButtons({ ...ask('ask_enrich_failed'), cause: 'quiet' }).map((b) => b.label)).toEqual(['Ask again', 'Leave', 'Drop'])
  })

  it('folds a closed ask to its outcome', () => {
    expect(askOutcome(ask('ask_partners_update'))).toBe('Monday 09:00')
    expect(askOutcome({ ...ask('ask_pricing_metric'), state: 'void', voidReason: 'the work ended' })).toBe('the work ended')
    expect(askOutcome(ask('ask_pricing_metric'))).toBe('')
  })
})
