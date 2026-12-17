import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Row, SessionRow } from '@opencomputer/sdk/computer'
import { AREA, fixture, ME } from '../areas-fixture'
import type { AreasSource, SayArgs, SourceEvents, StartArgs } from './areas-source'
import { ANSWER_HOLD_MS, createAreas } from './areas-store'
import { BOX_DRAFT } from './box'
import { memoryLocation, type Location } from './location'

const NOW = new Date(2026, 11, 16, 14, 20).getTime()

// A source that records what it is asked, and lets the test play the server.
function fake(rows: Row[] = fixture(NOW)) {
  const said: SayArgs[] = []
  const started: StartArgs[] = []
  const mutations: { name: string; args: Record<string, unknown> }[] = []
  let events: SourceEvents | null = null
  let refuse: string | null = null
  const source: AreasSource = {
    principal: { org: 'org_t', subject: ME },
    name: 'Maya',
    models: [],
    modes: [],
    cached: () => rows,
    open(on) {
      events = on
      on.status('online')
      return () => (events = null)
    },
    say: async (a) => void said.push(a),
    start: async (a) => void started.push(a),
    async mutate(name, args) {
      mutations.push({ name, args })
      if (refuse) throw new Error(refuse)
    },
  }
  return {
    source,
    said,
    started,
    mutations,
    named: (name: string) => mutations.filter((m) => m.name === name),
    push: (...put: Row[]) => events?.delta({ put }),
    status: (s: 'online' | 'offline' | 'outdated') => events?.status(s),
    refuse: (why: string | null) => (refuse = why),
  }
}

function open(first: Location = { screen: 'area', area: AREA.gtm }, f = fake()) {
  const location = memoryLocation(first)
  let stored: string | null = null
  const kept = { get: () => stored, set: (v: string) => void (stored = v) }
  const areas = createAreas({ source: f.source, location, kept, now: () => Date.now() })
  return { areas, f, location, kept, s: () => areas.get() }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
})
afterEach(() => vi.useRealTimers())

describe('arriving', () => {
  it('opens the area the location names, with the box on it', () => {
    const { s } = open()
    expect(s().loc).toEqual({ screen: 'area', area: AREA.gtm })
    expect(s().target).toEqual({ to: 'area', area: AREA.gtm })
    expect(s().sel).toBeNull()
    expect(s().order).toEqual([AREA.gtm, AREA.billing, AREA.platform, AREA.general])
  })

  it('resolves home to the first area by replace, never by a new entry', () => {
    const { s, location } = open({ screen: 'home' })
    expect(s().loc).toEqual({ screen: 'area', area: AREA.gtm })
    expect(location.stack).toEqual([{ screen: 'area', area: AREA.gtm }])
  })

  it('selects the work a link names and points the box at it', () => {
    const { s } = open({ screen: 'area', area: AREA.gtm, work: 'wk_pricing' })
    expect(s().sel).toEqual({ kind: 'work', id: 'wk_pricing' })
    expect(s().target).toEqual({ to: 'work', work: 'wk_pricing' })
  })

  it('records the visit to the area', () => {
    const { f } = open()
    expect(f.named('seen.set')[0].args).toEqual({ subject: AREA.gtm })
  })
})

describe('the selection', () => {
  it('moves through the view in its order: asks, work, suggestions, what was made', () => {
    const { areas, s } = open()
    const order = areas.order()
    expect(order.slice(0, 3)).toEqual([
      { kind: 'ask', id: 'ask_enrich_failed' },
      { kind: 'ask', id: 'ask_pricing_metric' },
      { kind: 'work', id: 'wk_partners' },
    ])
    expect(order[order.length - 1]?.kind).toBe('result')
    areas.move(1)
    expect(s().sel).toEqual(order[0])
    areas.move(1)
    areas.move(1)
    expect(s().sel).toEqual({ kind: 'work', id: 'wk_partners' })
    areas.move(-1)
    expect(s().sel).toEqual(order[1])
  })

  it('stops at the ends', () => {
    const { areas, s } = open()
    areas.move(-1)
    const last = areas.order().slice(-1)[0]
    expect(s().sel).toEqual(last)
    areas.move(1)
    expect(s().sel).toEqual(last)
  })

  it('writes the selected work into the location by replace', () => {
    const { areas, s, location } = open()
    areas.select({ kind: 'work', id: 'wk_pricing' })
    expect(s().loc).toEqual({ screen: 'area', area: AREA.gtm, work: 'wk_pricing' })
    areas.select({ kind: 'work', id: 'wk_outbound' })
    areas.select(null)
    expect(location.stack).toEqual([{ screen: 'area', area: AREA.gtm }])
  })

  it('moves the target with it, and back to the area when cleared', () => {
    const { areas, s } = open()
    areas.select({ kind: 'work', id: 'wk_pricing' })
    expect(s().target).toEqual({ to: 'work', work: 'wk_pricing' })
    areas.select({ kind: 'ask', id: 'ask_pricing_metric' })
    expect(s().target).toEqual({ to: 'ask', ask: 'ask_pricing_metric' })
    areas.select(null)
    expect(s().target).toEqual({ to: 'area', area: AREA.gtm })
  })

  it('marks work seen once it has stayed selected for a second', () => {
    const { areas, f } = open()
    areas.select({ kind: 'work', id: 'wk_pricing' })
    areas.select({ kind: 'work', id: 'wk_outbound' })
    vi.advanceTimersByTime(1100)
    expect(f.named('seen.set').map((m) => m.args.subject)).toEqual([AREA.gtm, 'wk_outbound'])
  })

  it('tells the server a timed ask is being read', () => {
    const { areas, f } = open()
    areas.select({ kind: 'ask', id: 'ask_pricing_metric' })
    expect(f.named('ask.seen')).toEqual([{ name: 'ask.seen', args: { ask: 'ask_pricing_metric' } }])
    areas.select({ kind: 'ask', id: 'ask_enrich_failed' })
    expect(f.named('ask.seen')).toHaveLength(1)
  })
})

describe('what arrives never moves the person', () => {
  it('leaves the selection, the target and the location where they are', () => {
    const { areas, s, f, location } = open()
    areas.select({ kind: 'work', id: 'wk_pricing' })
    areas.setDraft(BOX_DRAFT, 'half a thought')
    const before = { sel: s().sel, target: s().target, loc: s().loc, stack: [...location.stack] }
    const work = s().rows.work.get('wk_partners')!
    f.push(
      { ...work, version: 2, position: 99, stands: 'Five are in' },
      { ...s().rows.work.get('wk_pricing')!, version: 2, endedAt: new Date(NOW).toISOString(), endedAs: 'done' },
    )
    vi.setSystemTime(NOW + 120_000)
    areas.tick()
    f.status('offline')
    expect(s().rows.work.get('wk_partners')?.stands).toBe('Five are in')
    expect(s().sel).toBe(before.sel)
    expect(s().target).toBe(before.target)
    expect(s().loc).toBe(before.loc)
    expect(location.stack).toEqual(before.stack)
    expect(s().drafts[BOX_DRAFT]).toBe('half a thought')
  })

  it('holds arrivals behind "n new" while a row is selected, and admits them when it is cleared', () => {
    const { areas, s, f } = open()
    areas.select({ kind: 'work', id: 'wk_pricing' })
    const like = s().rows.work.get('wk_webinar')!
    f.push({ ...like, id: 'wk_fresh', sessionId: 'cs_fresh', title: 'Fresh', position: -5 })
    expect(s().waiting).toEqual({ wk_fresh: true })
    expect(areas.order().some((x) => x.id === 'wk_fresh')).toBe(false)
    areas.select(null)
    expect(s().waiting).toEqual({})
    expect(areas.order().some((x) => x.id === 'wk_fresh')).toBe(true)
  })

  it('lets arrivals in at once when nothing is selected and the pointer is away', () => {
    const { s, f } = open()
    const like = s().rows.work.get('wk_webinar')!
    f.push({ ...like, id: 'wk_fresh', sessionId: 'cs_fresh' })
    expect(s().waiting).toEqual({})
  })
})

describe('the box', () => {
  it('keeps its one draft when the selection and the target change', () => {
    const { areas, s } = open()
    areas.setDraft(BOX_DRAFT, 'newest email wins')
    areas.select({ kind: 'work', id: 'wk_pricing' })
    areas.select(null)
    areas.newWork()
    expect(s().drafts[BOX_DRAFT]).toBe('newest email wins')
  })

  it('says a line to the area, queued, and clears the draft', () => {
    const { areas, s, f } = open()
    areas.setDraft(BOX_DRAFT, 'clean up the crm before outbound goes wider')
    expect(areas.send()).toBe(true)
    expect(s().drafts[BOX_DRAFT]).toBeUndefined()
    expect(s().sending.cs_gtm).toMatchObject({ text: 'clean up the crm before outbound goes wider', failed: false })
    expect(f.said[0]).toMatchObject({ session: 'cs_gtm', opens: false, area: AREA.gtm, work: null, ifBusy: 'queue' })
  })

  it('steers the selected work, and interrupts on "send now"', () => {
    const { areas, f } = open()
    areas.select({ kind: 'work', id: 'wk_partners' })
    areas.setDraft(BOX_DRAFT, 'use the new deck')
    areas.send()
    areas.setDraft(BOX_DRAFT, 'stop, wrong deck')
    areas.send({ now: true })
    expect(f.said.map((a) => [a.session, a.work, a.ifBusy])).toEqual([
      ['cs_partners', 'wk_partners', 'steer'],
      ['cs_partners', 'wk_partners', 'interrupt'],
    ])
  })

  it('sends nothing from an empty draft', () => {
    const { areas, f } = open()
    areas.setDraft(BOX_DRAFT, '   ')
    expect(areas.send()).toBe(false)
    expect(f.said).toHaveLength(0)
  })

  it('forgets the pending line once the session carries its turn', () => {
    const { areas, s, f } = open()
    areas.setDraft(BOX_DRAFT, 'hello')
    areas.send()
    const turnId = s().sending.cs_gtm.turnId
    const row = s().rows.session.get('cs_gtm') as SessionRow
    f.push({ ...row, version: 2, lastExchange: { turnId, input: 'hello', by: ME, reply: null, state: 'working' } })
    expect(s().sending.cs_gtm).toBeUndefined()
    expect(s().turnTimes[turnId]).toMatchObject({ said: NOW, working: NOW })
  })

  it('marks a line that could not be delivered, and retries it', async () => {
    const f = fake()
    f.source.say = vi.fn().mockRejectedValueOnce(new Error('down')).mockResolvedValue(undefined)
    const { areas, s } = open(undefined, f)
    areas.setDraft(BOX_DRAFT, 'hello')
    areas.send()
    await vi.advanceTimersByTimeAsync(1)
    expect(s().sending.cs_gtm.failed).toBe(true)
    areas.retry('cs_gtm')
    expect(s().sending.cs_gtm).toMatchObject({ text: 'hello', failed: false })
    expect(f.source.say).toHaveBeenCalledTimes(2)
  })

  it('keeps a line said offline and sends it when the connection is back', () => {
    const { areas, s, f } = open()
    f.status('offline')
    areas.setDraft(BOX_DRAFT, 'hello')
    areas.send()
    expect(f.said).toHaveLength(0)
    const turnId = s().sending.cs_gtm.turnId
    f.status('online')
    expect(f.said).toHaveLength(1)
    expect(f.said[0]).toMatchObject({ text: 'hello', turnId })
  })

  it('starts work from "new work here", selects it and talks to it', () => {
    const { areas, s, f } = open()
    areas.newWork()
    expect(s().target).toEqual({ to: 'new', area: AREA.gtm })
    areas.setDraft(BOX_DRAFT, 'Draft the January partner update')
    areas.send()
    const started = f.started[0]
    expect(started).toMatchObject({ area: AREA.gtm, text: 'Draft the January partner update' })
    const work = `wk_${started.session.slice(3)}`
    expect(s().target).toEqual({ to: 'work', work })
    expect(s().sel).toEqual({ kind: 'work', id: work })
    expect(s().areas[AREA.gtm].work[0].work.id).toBe(work)
  })

  it('leaves "new work here" for what the box pointed at', () => {
    const { areas, s } = open()
    areas.select({ kind: 'work', id: 'wk_pricing' })
    areas.newWork()
    areas.leaveNew()
    expect(s().target).toEqual({ to: 'work', work: 'wk_pricing' })
  })

  it('steps the target back, the selection with it', () => {
    const { areas, s } = open()
    areas.select({ kind: 'ask', id: 'ask_pricing_metric' })
    expect(areas.clearTarget()).toBe(true)
    expect(s().target).toEqual({ to: 'work', work: 'wk_pricing' })
    expect(s().sel).toEqual({ kind: 'work', id: 'wk_pricing' })
    expect(areas.clearTarget()).toBe(true)
    expect(s().target).toEqual({ to: 'area', area: AREA.gtm })
    expect(s().sel).toBeNull()
    expect(areas.clearTarget()).toBe(false)
  })

  it('takes a suggestion in another area without leaving this one', () => {
    const { areas, s, location } = open()
    areas.select({ kind: 'work', id: 'wk_pricing' })
    areas.takeSuggestion('wk_webhooks')
    expect(s().target).toEqual({ to: 'work', work: 'wk_webhooks' })
    expect(s().sel).toBeNull()
    expect(s().loc.screen).toBe('area')
    expect(location.stack).toHaveLength(1)
  })

  it('does not move the target while the draft holds files', () => {
    const { areas, s } = open()
    areas.select({ kind: 'work', id: 'wk_pricing' })
    areas.setBoxFiles(1)
    areas.select({ kind: 'work', id: 'wk_outbound' })
    expect(s().sel).toEqual({ kind: 'work', id: 'wk_outbound' })
    expect(s().target).toEqual({ to: 'work', work: 'wk_pricing' })
    expect(areas.clearTarget()).toBe(false)
  })

  it('remembers the target and the draft for the next page', () => {
    const a = open()
    a.areas.select({ kind: 'work', id: 'wk_pricing' })
    a.areas.setDraft(BOX_DRAFT, 'kept')
    const kept = JSON.parse(a.kept.get() ?? '{}') as { target: unknown; drafts: Record<string, string>; lastArea: string }
    expect(kept).toMatchObject({ v: 1, lastArea: AREA.gtm, target: { to: 'work', work: 'wk_pricing' }, drafts: { box: 'kept' } })
  })
})

describe('answering an ask', () => {
  it('holds the answer for ten seconds, then sends it', () => {
    const { areas, s, f } = open()
    areas.answer('ask_pricing_metric', { choice: 'usage' })
    expect(s().held.ask_pricing_metric).toMatchObject({ label: 'Usage', until: NOW + ANSWER_HOLD_MS })
    expect(s().areas[AREA.gtm].counts.needs).toBe(1)
    expect(f.named('ask.answer')).toHaveLength(0)
    vi.advanceTimersByTime(ANSWER_HOLD_MS)
    expect(f.named('ask.answer')).toEqual([{ name: 'ask.answer', args: { ask: 'ask_pricing_metric', answer: { choice: 'usage' } } }])
    expect(s().held).toEqual({})
    expect(s().rows.ask.get('ask_pricing_metric')?.state).toBe('answered')
  })

  it('takes the answer back within the hold, and nothing is sent', () => {
    const { areas, s, f } = open()
    areas.answer('ask_pricing_metric', { choice: 'seats' })
    vi.advanceTimersByTime(4000)
    expect(areas.undoLast()).toBe(true)
    vi.advanceTimersByTime(ANSWER_HOLD_MS)
    expect(f.named('ask.answer')).toHaveLength(0)
    expect(s().rows.ask.get('ask_pricing_metric')?.state).toBe('open')
    expect(s().areas[AREA.gtm].counts.needs).toBe(2)
  })

  it('sends held answers at once when the page is hidden', () => {
    const { areas, f } = open()
    areas.answer('ask_pricing_metric', { choice: 'usage' })
    areas.flushHeld()
    expect(f.named('ask.answer')).toHaveLength(1)
    vi.advanceTimersByTime(ANSWER_HOLD_MS)
    expect(f.named('ask.answer')).toHaveLength(1)
  })

  it('answers the ask the box points at with what is typed, and steps the box back', () => {
    const { areas, s } = open()
    areas.select({ kind: 'ask', id: 'ask_pricing_metric' })
    areas.setDraft(BOX_DRAFT, 'usage, but show seats in the FAQ')
    areas.send()
    expect(s().held.ask_pricing_metric).toMatchObject({ answer: { text: 'usage, but show seats in the FAQ' } })
    expect(s().target).toEqual({ to: 'work', work: 'wk_pricing' })
  })

  it('opens the ask again when the server refuses the answer', async () => {
    const { areas, s, f } = open()
    f.refuse('it was already answered')
    areas.answer('ask_pricing_metric', { choice: 'usage' })
    await vi.advanceTimersByTimeAsync(ANSWER_HOLD_MS)
    expect(s().rows.ask.get('ask_pricing_metric')?.state).toBe('open')
    expect(s().toasts.slice(-1)[0]?.text).toBe('The answer was not taken: it was already answered')
  })
})

describe('done', () => {
  it('confirms finished work, steps to the next row, and can be undone', () => {
    const { areas, s, f } = open()
    areas.select({ kind: 'work', id: 'wk_outbound' })
    expect(areas.done('wk_outbound')).toBe(true)
    expect(s().works.get('wk_outbound')?.state).toBe('ended')
    expect(s().sel).toEqual({ kind: 'work', id: 'wk_enrich' })
    expect(f.named('work.end')[0].args).toEqual({ work: 'wk_outbound', as: 'done' })
    expect(areas.undoLast()).toBe(true)
    expect(s().works.get('wk_outbound')?.state).toBe('finished')
    expect(f.named('work.reopen')).toHaveLength(1)
  })

  it('does nothing on work that is still open', () => {
    const { areas, f } = open()
    expect(areas.done('wk_partners')).toBe(false)
    expect(f.named('work.end')).toHaveLength(0)
  })
})

describe('screens', () => {
  it('enters focus as a new entry, and leaves it with the work still selected', () => {
    const { areas, s, location } = open()
    areas.select({ kind: 'work', id: 'wk_pricing' })
    areas.focusSelected()
    expect(s().loc).toEqual({ screen: 'focus', work: 'wk_pricing' })
    expect(location.stack).toHaveLength(2)
    areas.leave()
    expect(s().loc).toEqual({ screen: 'area', area: AREA.gtm, work: 'wk_pricing' })
    expect(s().sel).toEqual({ kind: 'work', id: 'wk_pricing' })
    expect(s().target).toEqual({ to: 'work', work: 'wk_pricing' })
  })

  it('follows Back, the selection with it', () => {
    const { areas, s, location } = open()
    areas.select({ kind: 'work', id: 'wk_pricing' })
    areas.go({ screen: 'needs' })
    location.back()
    expect(s().loc).toEqual({ screen: 'area', area: AREA.gtm, work: 'wk_pricing' })
    expect(s().sel).toEqual({ kind: 'work', id: 'wk_pricing' })
  })

  it('takes Esc one step at a time', () => {
    const { areas, s } = open()
    areas.select({ kind: 'work', id: 'wk_pricing' })
    areas.newWork()
    areas.setKeysSheet(true)
    expect(areas.esc()).toBe(true)
    expect(s().keysSheet).toBe(false)
    expect(areas.esc()).toBe(true)
    expect(s().target).toEqual({ to: 'work', work: 'wk_pricing' })
    expect(areas.esc()).toBe(true)
    expect(s().sel).toBeNull()
    expect(areas.esc()).toBe(false)
  })

  it('opens another area with the box on it and nothing selected', () => {
    const { areas, s, f } = open()
    areas.select({ kind: 'work', id: 'wk_pricing' })
    areas.openArea(AREA.billing)
    expect(s().sel).toBeNull()
    expect(s().target).toEqual({ to: 'area', area: AREA.billing })
    expect(s().lastArea).toBe(AREA.billing)
    expect(f.named("seen.set").slice(-1)[0]?.args).toEqual({ subject: AREA.billing })
  })
})
