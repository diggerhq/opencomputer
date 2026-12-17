import { describe, expect, it } from 'vitest'
import type { LastExchange, OpRow, SessionRow } from '@opencomputer/sdk/computer'
import { AREA, fixture, ME } from '../areas-fixture'
import { applyDelta, buildIndex, causeKey, emptyAreaRows } from './area-rows'
import { chipOf, placingOf, sendPlan, stepBack, stripOf, suggestionsOf, targetOnSelect, touchRecent, validTarget, type Recent, type Sending } from './box'

const NOW = new Date(2026, 11, 16, 14, 20).getTime()
const rows = applyDelta(emptyAreaRows(), { put: fixture(NOW) })

describe('what the box talks to', () => {
  it('follows the selection: work, an ask, or the work that made a thing', () => {
    expect(targetOnSelect(null, { kind: 'work', id: 'wk_pricing' }, rows, AREA.gtm, false)).toEqual({ to: 'work', work: 'wk_pricing' })
    expect(targetOnSelect(null, { kind: 'ask', id: 'ask_pricing_metric' }, rows, AREA.gtm, false)).toEqual({ to: 'ask', ask: 'ask_pricing_metric' })
    expect(targetOnSelect(null, { kind: 'result', id: 'res_outbound_doc' }, rows, AREA.gtm, false)).toEqual({ to: 'work', work: 'wk_outbound' })
  })

  it('returns to the area when the selection is cleared', () => {
    expect(targetOnSelect({ to: 'work', work: 'wk_pricing' }, null, rows, AREA.gtm, false)).toEqual({ to: 'area', area: AREA.gtm })
  })

  it('stays where it is while the draft holds files', () => {
    const pinned = { to: 'work' as const, work: 'wk_pricing' }
    expect(targetOnSelect(pinned, { kind: 'work', id: 'wk_outbound' }, rows, AREA.gtm, true)).toBe(pinned)
    expect(targetOnSelect(pinned, null, rows, AREA.gtm, true)).toBe(pinned)
  })

  it('steps back one level at a time, and an area is the end', () => {
    const fromAsk = stepBack({ to: 'ask', ask: 'ask_pricing_metric' }, rows, AREA.gtm)
    expect(fromAsk).toEqual({ to: 'work', work: 'wk_pricing' })
    const fromWork = stepBack(fromAsk, rows, AREA.gtm)
    expect(fromWork).toEqual({ to: 'area', area: AREA.gtm })
    expect(stepBack(fromWork, rows, AREA.gtm)).toBe(fromWork)
    expect(stepBack({ to: 'new', area: AREA.gtm }, rows, AREA.gtm)).toEqual({ to: 'area', area: AREA.gtm })
    // An ask of an area's own session steps back to that area.
    expect(stepBack({ to: 'ask', ask: 'ask_gtm_referral' }, rows, AREA.billing)).toEqual({ to: 'area', area: AREA.gtm })
  })

  it('falls back to the open area when what it pointed at has gone', () => {
    expect(validTarget({ to: 'work', work: 'wk_gone' }, rows, AREA.gtm)).toEqual({ to: 'area', area: AREA.gtm })
    expect(validTarget(null, rows, AREA.gtm)).toEqual({ to: 'area', area: AREA.gtm })
    // An ask that was closed is its work.
    expect(validTarget({ to: 'ask', ask: 'ask_partners_update' }, rows, AREA.gtm)).toEqual({ to: 'work', work: 'wk_partners' })
  })

  it('names the target on the chip, and its area when that is another one', () => {
    expect(chipOf({ to: 'area', area: AREA.gtm }, rows, AREA.gtm)).toMatchObject({ text: 'GTM', clearable: false })
    expect(chipOf({ to: 'work', work: 'wk_pricing' }, rows, AREA.gtm)).toMatchObject({ text: 'Pricing page rewrite', area: null, clearable: true })
    expect(chipOf({ to: 'work', work: 'wk_webhooks' }, rows, AREA.gtm)).toMatchObject({ text: 'Stripe webhook retries', area: 'Billing' })
    expect(chipOf({ to: 'new', area: AREA.gtm }, rows, AREA.gtm).text).toBe('New work in GTM')
    expect(chipOf({ to: 'ask', ask: 'ask_pricing_metric' }, rows, AREA.gtm).text).toBe('answering: Lead the pricing page with usage or with seats?')
  })
})

describe('what a send becomes', () => {
  it('steers work, queues behind an area, and interrupts only on "send now"', () => {
    expect(sendPlan({ to: 'work', work: 'wk_pricing' }, rows, false)).toMatchObject({ kind: 'turn', to: 'work', session: 'cs_pricing', ifBusy: 'steer' })
    expect(sendPlan({ to: 'area', area: AREA.gtm }, rows, false)).toMatchObject({ kind: 'turn', to: 'area', session: 'cs_gtm', ifBusy: 'queue' })
    expect(sendPlan({ to: 'area', area: AREA.gtm }, rows, true)).toMatchObject({ ifBusy: 'interrupt' })
    expect(sendPlan({ to: 'work', work: 'wk_pricing' }, rows, true)).toMatchObject({ ifBusy: 'interrupt' })
  })

  it('starts work from "new work here", and answers the ask it points at', () => {
    expect(sendPlan({ to: 'new', area: AREA.gtm }, rows, false)).toEqual({ kind: 'start', area: AREA.gtm })
    expect(sendPlan({ to: 'ask', ask: 'ask_pricing_metric' }, rows, false)).toEqual({ kind: 'answer', ask: 'ask_pricing_metric' })
  })
})

describe('the strip above the box', () => {
  const session = rows.session.get('cs_gtm') as SessionRow
  const base = { session, to: 'area' as const, name: 'GTM', now: NOW, online: true, doing: null, saidAt: NOW - 8000, workingSince: null, sending: null }
  const ex = (state: LastExchange['state'], reply: string | null = null): LastExchange => ({ turnId: 'tn_x', input: 'clean up the crm', by: ME, reply, state })
  const sending: Sending = { turnId: 'tn_new', session: 'cs_gtm', text: 'clean up the crm', at: NOW - 200, now: false, failed: false }

  it('shows the words at once, and "sending…" only after a moment', () => {
    const s = stripOf({ ...base, exchange: session.lastExchange ?? null, sending })
    expect(s).toMatchObject({ turnId: 'tn_new', words: 'clean up the crm', line: null })
    expect(stripOf({ ...base, exchange: session.lastExchange ?? null, sending, now: NOW + 2000 })?.line?.text).toBe('sending…')
  })

  it('says a line is unsent while offline, and offers a retry when it failed', () => {
    expect(stripOf({ ...base, exchange: null, sending, online: false })?.line?.text).toBe('unsent · will send when you are back online')
    expect(stripOf({ ...base, exchange: null, sending: { ...sending, failed: true } })?.line).toMatchObject({ text: 'could not be delivered', action: 'retry', tone: 'alert' })
    expect(stripOf({ ...base, exchange: ex('failed') })?.line).toMatchObject({ action: 'retry' })
  })

  it('walks the states of the last exchange', () => {
    expect(stripOf({ ...base, exchange: ex('received') })?.line?.text).toBe('sent')
    expect(stripOf({ ...base, exchange: ex('starting') })?.line?.text).toBe('waking GTM…')
    expect(stripOf({ ...base, exchange: ex('working'), doing: 'Reading' })?.line).toMatchObject({ text: 'Reading… 0:08', live: true })
    expect(stripOf({ ...base, exchange: ex('working'), saidAt: null })?.line?.text).toBe('Working…')
    expect(stripOf({ ...base, exchange: ex('replied', 'Tracking it as CRM cleanup.') })?.line).toMatchObject({ text: 'Tracking it as CRM cleanup.', tone: 'reply' })
  })

  it('offers "send now" for a line queued behind what an area is doing, never for work', () => {
    const running = { ...session, status: 'running' as const, activeTurnId: 'tn_other' }
    expect(stripOf({ ...base, session: running, exchange: ex('received') })?.line).toMatchObject({ text: 'queued behind what it is doing', action: 'send-now' })
    expect(stripOf({ ...base, session: running, to: 'work', exchange: ex('received') })?.line).toMatchObject({ text: 'sent', action: null })
  })

  it('knows a reply is longer than its first line', () => {
    expect(stripOf({ ...base, exchange: session.lastExchange ?? null })?.more).toBe(true)
    expect(stripOf({ ...base, session: { ...session, lastText: session.lastExchange?.reply ?? null }, exchange: session.lastExchange ?? null })?.more).toBe(false)
  })

  it('is absent when nothing was said', () => {
    expect(stripOf({ ...base, exchange: null })).toBeNull()
  })
})

describe('the placing line', () => {
  const ix = buildIndex(rows, ME)

  it('names a hand-on, with nothing to undo', () => {
    const p = placingOf(ix.opsByCause.get(causeKey('cs_gtm', 'tn_gtm_1')), rows)
    expect(p?.parts).toEqual([{ text: "handed to 'Design-partner calls'", undo: null }])
    expect(p?.started).toBeNull()
  })

  it('names started work with its undo, and leaves out what was undone', () => {
    const op: OpRow = {
      ...(rows.op.get('op_gtm_tell') as OpRow),
      id: 'op_start',
      name: 'work.start' as OpRow['name'],
      workId: 'wk_webinar',
      args: { title: 'CRM cleanup' },
      inverse: { name: 'work.end' },
    }
    const p = placingOf([op], rows)
    expect(p).toMatchObject({ parts: [{ text: "started 'CRM cleanup'", undo: 'op_start' }], started: 'wk_webinar' })
    expect(placingOf([{ ...op, undoneBy: 'op_z' }], rows)).toBeNull()
    expect(placingOf(undefined, rows)).toBeNull()
  })

  it('names what the turn made', () => {
    const made: OpRow = { ...(rows.op.get('op_gtm_tell') as OpRow), id: 'op_made', name: 'result.add', args: { id: 'res_outbound_doc' } }
    expect(placingOf([made], rows)?.made.map((r) => r.id)).toEqual(['res_outbound_doc'])
  })
})

describe('the suggestions of an empty box', () => {
  const recent = rows.pref.get(`${ME}:recent`)!.value as Recent[]

  it('lists the work the person was last close to, newest first, with why', () => {
    const s = suggestionsOf(recent, rows, NOW)
    expect(s.map((x) => x.work.id)).toEqual(['wk_partners', 'wk_pricing', 'wk_webhooks', 'wk_outbound', 'wk_coldstart'])
    expect(s[0].why).toBe('you said a line at 13:08')
    expect(s[2].why).toBe('in focus yesterday until 17:40')
    expect(s[2].area?.name).toBe('Billing')
  })

  it('filters by what is typed, and leaves out the current target', () => {
    expect(suggestionsOf(recent, rows, NOW, 'pric').map((x) => x.work.id)).toEqual(['wk_pricing'])
    expect(suggestionsOf(recent, rows, NOW, '', { to: 'work', work: 'wk_partners' }).map((x) => x.work.id)).not.toContain('wk_partners')
  })

  it('keeps five, the newest first, each work once', () => {
    const next = touchRecent(recent, 'wk_outbound', 'focus', new Date(NOW).toISOString())
    expect(next).toHaveLength(5)
    expect(next[0]).toMatchObject({ work: 'wk_outbound', why: 'focus' })
    expect(next.filter((r) => r.work === 'wk_outbound')).toHaveLength(1)
    expect(touchRecent(recent, 'wk_teardown', 'said', new Date(NOW).toISOString())).toHaveLength(5)
  })
})
