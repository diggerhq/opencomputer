import { describe, expect, it } from 'vitest'
import type { AskRow, Row } from '@opencomputer/sdk/computer'
import { AREA, fixture, ME } from '../areas-fixture'
import { applyDelta, buildIndex, emptyAreaRows } from './area-rows'
import { areaView, askButtons, leftAlone, needsView, workLine, workProgress, workView, type Held, type WorkView } from './area-views'

// A Wednesday at 14:20, local time: every time of the fixture is set against it.
const NOW = new Date(2026, 11, 16, 14, 20).getTime()

function views(extra: Row[] = [], held: Record<string, Held> = {}, now = NOW) {
  const rows = applyDelta(emptyAreaRows(), { put: [...fixture(NOW), ...extra] })
  const ix = buildIndex(rows, ME)
  const v = { me: ME, now, held }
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

  it('shows progress only while working', () => {
    expect(workProgress(works.get('wk_partners')!)).toEqual({ done: 3, of: 10 })
    expect(workProgress(works.get('wk_coldstart')!)).toBe('working_out')
    expect(workProgress(works.get('wk_pricing')!)).toBeNull()
  })

  it('marks working work late once its promised time has passed', () => {
    const later = views([], {}, NOW + 2 * 3_600_000).works.get('wk_partners')!
    expect(later.state).toBe('working')
    expect(later.late).toBe(true)
    expect(later.right).toBe('late · said 16:00')
  })
})

describe('an area, where things stand', () => {
  it('holds the open work in order, without ended and lapsed work', () => {
    const gtm = views().area(AREA.gtm)
    expect(gtm.work.map((w) => w.work.id)).toEqual(['wk_partners', 'wk_pricing', 'wk_outbound', 'wk_enrich', 'wk_launchpost', 'wk_teardown', 'wk_webinar'])
    expect(gtm.foot).toMatchObject({ done: 1, lapsed: 1, decided: 3 })
    expect(gtm.live).toBe(true)
  })

  it('lists the asks for the person once, and suggestions apart', () => {
    const gtm = views().area(AREA.gtm)
    expect(gtm.needs.map((n) => n.ask.id)).toEqual(['ask_enrich_failed', 'ask_pricing_metric'])
    expect(gtm.suggested.map((a) => a.id)).toEqual(['ask_gtm_referral'])
    expect(gtm.counts.needs).toBe(2)
  })

  it('counts what happened since the visit before this one', () => {
    const gtm = views().area(AREA.gtm)
    expect(gtm.since).toMatchObject({ finished: 1, made: 3, asked: 2, decided: 1 })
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

  it('keeps an answer in its hold listed, and no longer counts it', () => {
    const held = { ask_pricing_metric: { answer: { choice: 'usage' }, label: 'Usage', until: NOW + 10_000 } }
    const v = views([], held)
    expect(v.area(AREA.gtm).counts.needs).toBe(1)
    expect(v.area(AREA.gtm).needs).toHaveLength(2)
    // The work is no longer the person's: it rests until the answer is sent.
    expect(v.works.get('wk_pricing')!.state).not.toBe('yours')
    expect(v.needs.count).toBe(views().needs.count - 1)
  })
})

describe('"Needs you", across areas', () => {
  it('puts the asks that hold a running turn first, then the oldest', () => {
    const { needs } = views()
    expect(needs.needs[0].from).toBe('session')
    expect(needs.needs.map((n) => n.ask.id)).toEqual(['hask_invoicepdf_1', 'ask_hiring_salary', 'ask_enrich_failed', 'ask_pricing_metric', 'ask_webhooks_deploy'])
    expect(needs.count).toBe(5)
  })

  it('lists finished work not yet confirmed, and what was decided without asking', () => {
    const { needs } = views()
    expect(needs.finished.map((w) => w.work.id)).toEqual(['wk_outbound', 'wk_hiring', 'wk_dunning'])
    expect(needs.decided.map((d) => (d.kind === 'op' ? d.op.id : d.ask.id))).toEqual([
      'op_pricing_footer',
      'op_webhooks_backoff',
      'op_outbound_rename',
      'ask_partners_update',
    ])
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

  it('says what happens when it is left alone', () => {
    expect(leftAlone(ask('ask_pricing_metric'), NOW)).toBe('Usage at 15:00')
    expect(leftAlone(ask('ask_webhooks_deploy'), NOW)).toBe('it waits')
    expect(leftAlone(ask('ask_enrich_failed'), NOW)).toBe('it stays as it is')
  })
})
