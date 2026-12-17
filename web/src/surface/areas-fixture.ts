import type { AreaRow, Ask, AskRow, LastExchange, OpRow, PrefRow, ResultRow, Row, SeenRow, SessionRow, WorkRow } from '@opencomputer/sdk/computer'
import { addNeeds } from './areas-fixture-needs'
import { newSessionRow, newWorkRow } from './store/area-rows'

// The rows the demo of areas and work shows (`areas-demo.ts`): one person at a
// small software company, a morning's worth of work in four areas, written by
// hand and typed by the SDK's row types. Every time is set against `now`, so
// the screen reads the same on any day it is opened.

export const ME = 'usr_maya'
export const NAME = 'Maya Okafor'
export const ORG = 'org_demo'

export const AREA = { general: 'ar_general', gtm: 'ar_gtm', billing: 'ar_billing', platform: 'ar_platform' } as const

const MIN = 60_000

export function fixture(now: number): Row[] {
  const iso = (t: number) => new Date(t).toISOString()
  const ago = (minutes: number) => now - minutes * MIN
  // A clock time `days` days back (negative: ahead).
  const day = (days: number, h: number, m = 0) => {
    const d = new Date(now)
    d.setDate(d.getDate() - days)
    d.setHours(h, m, 0, 0)
    return d.getTime()
  }
  // The next half hour that is at least `minutes` away: a promised time reads "12:30", not "12:17".
  const by = (minutes: number) => Math.ceil((now + minutes * MIN) / (30 * MIN)) * 30 * MIN

  const rows: Row[] = []
  const owner = { id: ME, name: NAME }

  // ---- areas ----
  const area = (id: string, name: string, heldTo: string | null, daysOld: number, isDefault = false): AreaRow => ({
    kind: 'area',
    id,
    version: 1,
    owner: ME,
    name,
    heldTo,
    instructions: '',
    nameBy: ME,
    heldBy: heldTo ? ME : null,
    sessionId: `cs_${id.slice(3)}`,
    isDefault,
    archivedAt: null,
    createdAt: iso(day(daysOld, 9)),
  })
  rows.push(
    area(AREA.general, 'General', null, 90, true),
    area(AREA.gtm, 'GTM', 'Ten design partners talking to us by January', 41),
    area(AREA.billing, 'Billing', 'Usage-based invoices live before the March price change', 33),
    area(AREA.platform, 'Platform', 'Cold start under 300 ms at p95', 60),
  )

  const exchange = (turnId: string, input: string, reply: string | null, state: LastExchange['state'] = 'replied'): LastExchange => ({
    turnId,
    input,
    by: ME,
    reply,
    state,
  })

  // An area's own session.
  const areaSession = (areaId: string, title: string, last: { at: number; ex: LastExchange | null; text?: string }): SessionRow => ({
    ...newSessionRow({ id: `cs_${areaId.slice(3)}`, title, owner, at: day(30, 9), part: 'area', model: 'claude-sonnet-4-5' }),
    version: 1,
    lastActiveAt: iso(last.at),
    lastExchange: last.ex,
    lastText: last.text ?? last.ex?.reply ?? null,
  })
  rows.push(
    areaSession(AREA.general, 'General', {
      at: day(1, 16, 40),
      ex: exchange('tn_gen_1', 'what did we agree with Tomás about the offsite budget?', 'EUR 14,000 all in, flights included; he sends the venue contract this week.'),
    }),
    areaSession(AREA.gtm, 'GTM', {
      at: ago(72),
      ex: exchange(
        'tn_gtm_1',
        'Ramp said yes on the call, they want SSO before a pilot though',
        'Noted on Design-partner calls: Ramp is in, and SSO is now the one thing between them and a pilot.',
      ),
      text: 'Noted on Design-partner calls: Ramp is in, and SSO is now the one thing between them and a pilot.\n\nI also moved their follow-up to Tuesday, after the SSO estimate is due from Platform.',
    }),
    areaSession(AREA.billing, 'Billing', {
      at: day(1, 11, 5),
      ex: exchange('tn_bil_1', 'are we still on for the March change?', 'Yes. Two things stand between us and it: the invoice PDF and the retry fix. Both are moving.'),
    }),
    areaSession(AREA.platform, 'Platform', { at: day(2, 15, 20), ex: null }),
  )

  // ---- work ----
  let position = 0
  const work = (
    key: string,
    areaId: string,
    title: string,
    w: Partial<WorkRow>,
    s: Partial<SessionRow> & { said?: [string, string | null, LastExchange['state']?] } = {},
  ) => {
    const sessionId = `cs_${key}`
    const { said, ...session } = s
    const created = ms(w.createdAt) ?? day(6, 10)
    rows.push({
      ...newWorkRow({ id: `wk_${key}`, areaId, sessionId, title, by: ME, at: created, position: position++ }),
      version: 1,
      ...w,
    } as WorkRow)
    rows.push({
      ...newSessionRow({ id: sessionId, title, owner, at: created, workId: `wk_${key}`, model: 'claude-sonnet-4-5' }),
      version: 1,
      lastActiveAt: w.stateAt ?? iso(created),
      lastExchange: said ? exchange(`tn_${key}_1`, said[0], said[1], said[2] ?? 'replied') : null,
      lastText: said?.[1] ?? null,
      ...session,
    })
  }
  const ms = (i: string | null | undefined) => (i ? Date.parse(i) : null)

  // GTM: one of every state.
  work(
    'partners',
    AREA.gtm,
    'Design-partner calls',
    {
      aim: 'Ten design partners on a call before January',
      stands: 'Three of ten are in: Ramp, Linear and Vanta · four more have a slot this week',
      next: 'Chase Retool and Replit for a slot; send Ramp the SSO estimate on Tuesday',
      hearNextAt: iso(by(95)),
      stateAt: iso(ago(72)),
      createdAt: iso(day(12, 10)),
    },
    { status: 'running', activeTurnId: 'tn_partners_9', said: ['use the new deck for the Retool call', 'Will do. The Retool invite now carries the December deck.'] },
  )
  work(
    'pricing',
    AREA.gtm,
    'Pricing page rewrite',
    {
      aim: 'A pricing page a design partner can read in a minute',
      stands: 'Copy and the three tiers are drafted; the headline number is the open choice',
      next: 'Publish the preview once the lead metric is chosen',
      hearNextAt: iso(by(180)),
      stateAt: iso(ago(34)),
      createdAt: iso(day(5, 14)),
    },
    { said: ['keep the free tier visible above the fold', 'Done. The free tier is the first card, with the limits under it.'] },
  )
  work(
    'outbound',
    AREA.gtm,
    'Outbound sequence v2',
    {
      aim: 'A sequence that gets replies from platform leads',
      stands: 'Five emails drafted and tested on 60 leads',
      finishedAt: iso(day(1, 19, 42)),
      finishLine: 'Five-email sequence is ready: 11% replied on the test batch, up from 4%',
      finishResult: 'res_outbound_doc',
      stateAt: iso(day(1, 19, 42)),
      createdAt: iso(day(8, 11)),
    },
    { said: ['shorter subject lines please', 'Cut all five to under six words; the test batch went out with those.'] },
  )
  work(
    'enrich',
    AREA.gtm,
    'Lead list enrichment',
    {
      aim: 'Titles and company size on the 400 conference leads',
      stands: '212 of 400 leads enriched before it stopped',
      stateAt: iso(ago(51)),
      createdAt: iso(day(2, 9, 30)),
    },
    { said: ['skip anyone at a company under 20 people', 'Skipping them: 38 leads so far.'] },
  )
  work(
    'launchpost',
    AREA.gtm,
    'Launch post for the partner program',
    {
      aim: 'A post that goes out the day the program opens',
      stands: 'Draft is final apart from two customer quotes',
      wait: { line: 'until legal signs off the two customer quotes', at: iso(day(-1, 9)) },
      waitAt: iso(day(-1, 9)),
      stateAt: iso(day(1, 15, 10)),
      createdAt: iso(day(9, 13)),
    },
    { said: ['ask legal about the Vanta quote too', 'Sent both quotes to legal; they answer by tomorrow morning.'] },
  )
  work('teardown', AREA.gtm, 'Competitor teardown: Modal and E2B', {
    aim: 'What they charge, what they promise, where we win',
    stands: 'Pricing compared; the cold-start benchmarks are half run',
    hearNextAt: iso(day(2, 16)),
    stateAt: iso(day(3, 11)),
    createdAt: iso(day(10, 10)),
  })
  work('webinar', AREA.gtm, 'Webinar with the Vercel team', {
    aim: 'A joint session on agents in CI',
    stands: 'Date agreed for 22 January; outline shared with their DevRel',
    stateAt: iso(day(4, 14)),
    createdAt: iso(day(15, 10)),
  })
  work('booth', AREA.gtm, 'KubeCon booth logistics', {
    stands: 'Booth booked, swag ordered, three people travelling',
    finishedAt: iso(day(6, 12)),
    finishLine: 'Booth, swag and travel are booked',
    endedAt: iso(day(5, 9, 30)),
    endedAs: 'done',
    stateAt: iso(day(5, 9, 30)),
    createdAt: iso(day(30, 10)),
  })
  work('casestudy', AREA.gtm, 'Case study: the Fly.io migration', {
    stands: 'Waiting on a customer who went quiet in November',
    lapsedAt: iso(day(8, 9)),
    stateAt: iso(day(24, 9)),
    createdAt: iso(day(40, 10)),
  })

  // Billing.
  work(
    'invoicepdf',
    AREA.billing,
    'Invoice PDF line items',
    {
      aim: 'One line per metered resource, with the unit price',
      stands: 'Renderer rewritten; backfilling November to check the totals',
      hearNextAt: iso(by(60)),
      stateAt: iso(ago(18)),
      createdAt: iso(day(4, 10)),
    },
    { status: 'waiting', activeTurnId: 'tn_invoicepdf_4' },
  )
  work(
    'webhooks',
    AREA.billing,
    'Stripe webhook retries',
    {
      aim: 'No invoice event lost when our endpoint is down',
      stands: 'Retries are idempotent; soak test at 2 of 4 hours',
      hearNextAt: iso(by(130)),
      stateAt: iso(ago(40)),
      createdAt: iso(day(3, 15)),
    },
    { status: 'running', activeTurnId: 'tn_webhooks_6' },
  )
  work('dunning', AREA.billing, 'Dunning emails', {
    aim: 'Three reminders before a card failure suspends an org',
    finishedAt: iso(day(2, 17, 5)),
    finishLine: 'Three reminders at day 1, 4 and 9; copy approved by support',
    finishResult: 'res_dunning_pr',
    stateAt: iso(day(2, 17, 5)),
    createdAt: iso(day(9, 10)),
  })
  work('taxid', AREA.billing, 'VAT IDs on EU invoices', {
    stands: 'Field added; validation against VIES still to do',
    stateAt: iso(day(6, 10)),
    createdAt: iso(day(14, 10)),
  })

  // Platform.
  work(
    'coldstart',
    AREA.platform,
    'Snapshot restore profiling',
    {
      aim: 'Find the 180 ms we lose between restore and first exec',
      stands: 'Tracing three restore paths to see where the time goes',
      hearNextAt: iso(by(150)),
      stateAt: iso(ago(25)),
      createdAt: iso(day(1, 10)),
    },
    { status: 'running', activeTurnId: 'tn_coldstart_3' },
  )
  work('arm64', AREA.platform, 'Flaky e2e on arm64', {
    stands: 'Fix is in a pull request',
    wait: { line: 'until the fix merges', on: { result: 'res_arm64_pr', state: 'merged' } },
    stateAt: iso(day(1, 12)),
    createdAt: iso(day(3, 10)),
  })
  work('firecracker', AREA.platform, 'Firecracker 1.9 upgrade', {
    stands: 'Changelog read; two breaking changes to plan for',
    stateAt: iso(day(7, 10)),
    createdAt: iso(day(12, 10)),
  })

  // General.
  work('offsite', AREA.general, 'Lisbon offsite budget', {
    stands: 'EUR 14,000 agreed with Tomás; venue contract due this week',
    stateAt: iso(day(1, 16, 40)),
    createdAt: iso(day(7, 10)),
  })
  work('hiring', AREA.general, 'Take-home for the DevRel role', {
    aim: 'A two-hour exercise candidates do not resent',
    finishedAt: iso(day(1, 14, 20)),
    finishLine: 'Exercise and rubric are written; two engineers tried it in under two hours',
    finishResult: 'res_hiring_doc',
    stateAt: iso(day(1, 14, 20)),
    createdAt: iso(day(6, 10)),
  })

  // A helper of the partner calls, running.
  rows.push({
    ...newSessionRow({ id: 'cs_partners_h1', title: 'Find the right contact at Replit', owner, at: ago(20), workId: 'wk_partners', parentSession: 'cs_partners', part: 'helper' }),
    version: 1,
    status: 'running',
    activeTurnId: 'tn_partners_h1',
  })

  // ---- asks ----
  // An Org ask is one of two kinds: `choose` (two to four options, one
  // recommended) or `provide`; the product's own are `attention`.
  type AskType = 'choose' | 'provide' | 'attention'
  const ask = (id: string, a: Partial<AskRow> & Pick<AskRow, 'sessionId' | 'line' | 'why'> & { type: AskType }): AskRow =>
    ({
    kind: 'ask',
    id,
    version: 1,
    workId: null,
    areaId: null,
    forMember: ME,
    by: a.sessionId,
    source: 'agent',
    cause: null,
    options: [],
    accepts: null,
    recommend: null,
    state: 'open',
    answer: null,
    answeredBy: null,
    voidReason: null,
    openedAt: iso(ago(30)),
    closedAt: null,
    ...a,
    }) as AskRow
  rows.push(
    // A choice.
    ask('ask_pricing_metric', {
      workId: 'wk_pricing',
      sessionId: 'cs_pricing',
      type: 'choose',
      line: 'Lead the pricing page with usage or with seats?',
      why: 'The preview cannot be published until the headline number is one or the other.',
      options: [
        { id: 'usage', label: 'Usage', detail: '$0.04 per sandbox-hour, as the calculator shows it' },
        { id: 'seats', label: 'Seats', detail: '$40 per developer a month' },
        { id: 'both', label: 'Both, side by side' },
      ],
      recommend: 'usage',
      openedAt: iso(ago(34)),
    }),
    // The product's own ask: a session that stopped.
    ask('ask_enrich_failed', {
      workId: 'wk_enrich',
      sessionId: 'cs_enrich',
      source: 'product',
      type: 'attention',
      cause: 'failed',
      line: 'Stopped: the enrichment API rejected its key',
      why: '188 leads are left. Nothing is lost; it can pick up where it stopped.',
      options: [
        { id: 'retry', label: 'Retry' },
        { id: 'leave', label: 'Leave' },
        { id: 'drop', label: 'Drop' },
      ],
      openedAt: iso(ago(51)),
    }),
    // An approval: a choice with two labelled options.
    ask('ask_webhooks_deploy', {
      workId: 'wk_webhooks',
      sessionId: 'cs_webhooks',
      type: 'choose',
      line: 'Turn the new retry path on for 5% of orgs?',
      why: 'The soak test needs real traffic for its last two hours.',
      options: [
        { id: 'on', label: 'Turn it on for 5%', detail: 'It can be turned off again from the flag page' },
        { id: 'hold', label: 'Keep it off' },
      ],
      recommend: 'on',
      openedAt: iso(ago(22)),
    }),
    // Something to provide.
    ask('ask_hiring_salary', {
      areaId: AREA.general,
      sessionId: 'cs_general',
      type: 'provide',
      accepts: 'text',
      line: 'What salary band goes on the DevRel posting?',
      why: 'The posting is otherwise ready to publish.',
      openedAt: iso(day(1, 15)),
    }),
    // An area's own session asks, with an option that starts work.
    ask('ask_gtm_referral', {
      areaId: AREA.gtm,
      sessionId: 'cs_gtm',
      type: 'choose',
      line: 'Start a referral note for partners?',
      why: 'Linear and Vanta both offered an introduction without being asked.',
      options: [
        { id: 'start', label: 'Start it', apply: { name: 'work.start', args: { title: 'Partner referrals' } } },
        { id: 'no', label: 'Not now' },
      ],
      recommend: 'start',
      openedAt: iso(ago(70)),
    }),
    // Answered earlier this week.
    ask('ask_partners_update', {
      workId: 'wk_partners',
      sessionId: 'cs_partners',
      type: 'choose',
      line: 'Send the partner update on Monday or on Tuesday?',
      why: 'The update was ready on Friday.',
      options: [
        { id: 'mon', label: 'Monday 09:00' },
        { id: 'tue', label: 'Tuesday 09:00' },
      ],
      recommend: 'mon',
      state: 'answered',
      answer: { choice: 'mon' },
      answeredBy: ME,
      openedAt: iso(day(4, 16)),
      closedAt: iso(day(3, 18)),
    }),
  )

  // A harness ask: the session wants to run a command.
  const approval: Ask = {
    id: 'hask_invoicepdf_1',
    sessionId: 'cs_invoicepdf',
    turnId: 'tn_invoicepdf_4',
    kind: 'approval',
    status: 'open',
    createdAt: iso(ago(6)),
    closedAt: null,
    closedBy: null,
    answer: null,
    approval: { toolName: 'Bash', title: 'Run the November backfill against the billing replica', command: 'npm run backfill -- --month 2026-11 --replica' },
    question: null,
    secret: null,
  }
  const pdf = rows.find((r): r is SessionRow => r.kind === 'session' && r.id === 'cs_invoicepdf')
  if (pdf) pdf.asks = [approval]

  // ---- what was made ----
  const result = (id: string, sessionId: string, type: ResultRow['type'], title: string, ref: string, at: number, state: string | null = null): ResultRow => ({
    kind: 'result',
    id,
    version: 1,
    sessionId,
    type,
    ref,
    title,
    state,
    stateAt: state ? at : null,
    meta: null,
    pull: null,
    createdAt: iso(at),
  })
  rows.push(
    result('res_outbound_doc', 'cs_outbound', 'document', 'Outbound sequence v2', 'docs/outbound-sequence-v2.md', day(1, 19, 40)),
    result('res_pricing_preview', 'cs_pricing', 'preview', 'Pricing page preview', 'https://pricing-rewrite.preview.example.com', ago(140), 'running'),
    result('res_partners_sheet', 'cs_partners', 'file', 'Design partners: who, when, what they asked for', 'partners/tracker.csv', ago(72)),
    result('res_teardown_doc', 'cs_teardown', 'document', 'Modal and E2B: pricing compared', 'docs/teardown-pricing.md', day(3, 11)),
    result('res_dunning_pr', 'cs_dunning', 'pr', 'Dunning emails at day 1, 4 and 9', 'https://github.com/acme/billing/pull/412', day(2, 17), 'open'),
    result('res_webhooks_pr', 'cs_webhooks', 'pr', 'Idempotent webhook retries', 'https://github.com/acme/billing/pull/419', day(1, 10), 'open'),
    result('res_arm64_pr', 'cs_arm64', 'pr', 'Pin the arm64 runner image', 'https://github.com/acme/platform/pull/2231', day(1, 12), 'open'),
    result('res_hiring_doc', 'cs_hiring', 'document', 'DevRel take-home and rubric', 'docs/devrel-take-home.md', day(1, 14, 18)),
  )

  // ---- the record of changes ----
  // The names of the mutations of areas and work are not in this branch's
  // `MutationName` table yet (design 025 8.4), so each is cast here.
  const op = (id: string, name: string, at: number, o: Partial<OpRow>): OpRow =>
    ({
    kind: 'op',
    id,
    version: 1,
    at,
    by: ME,
    name: name as OpRow['name'],
    args: {},
    inverse: null,
    fields: null,
    sessionId: null,
    trackId: null,
    atSeq: null,
    undoneBy: null,
    ...o,
    }) as OpRow
  rows.push(
    // What the person's last line to GTM became.
    op('op_gtm_tell', 'session.tell', ago(72), {
      by: 'cs_gtm',
      workId: 'wk_partners',
      areaId: AREA.gtm,
      cause: { session: 'cs_gtm', turn: 'tn_gtm_1' },
      args: { title: 'Design-partner calls' },
    }),
    // Decided: what the work's session settled itself and recorded.
    op('op_pricing_footer', 'work.decided', day(1, 21, 15), {
      by: 'cs_pricing',
      workId: 'wk_pricing',
      areaId: AREA.gtm,
      why: 'Three inbound links from the docs point at it.',
      args: { line: 'kept the old pricing table reachable at /pricing/classic' },
      inverse: { name: 'work.decided' },
    }),
    op('op_outbound_sender', 'work.decided', day(2, 10), {
      by: 'cs_outbound',
      workId: 'wk_outbound',
      areaId: AREA.gtm,
      why: 'Replies to a person ran twice those to a team address in the test.',
      args: { line: 'sent the sequence from Maya, not from the team address' },
      inverse: { name: 'work.decided' },
    }),
    op('op_webhooks_backoff', 'work.decided', day(1, 9, 50), {
      by: 'cs_webhooks',
      workId: 'wk_webhooks',
      areaId: AREA.billing,
      why: 'Stripe gives up on an event after three days; six-hour gaps would use most of them.',
      args: { line: 'capped retry backoff at one hour, not six' },
      inverse: { name: 'work.decided' },
    }),
  )

  // ---- what the person has seen ----
  const seen = (subject: string, at: number, prevAt: number | null): SeenRow => ({
    kind: 'seen',
    id: `${ME}:${subject}`,
    version: 1,
    member: ME,
    subject,
    at: iso(at),
    prevAt: prevAt === null ? null : iso(prevAt),
  })
  rows.push(
    seen(AREA.gtm, ago(2), day(1, 18, 10)),
    seen(AREA.billing, day(1, 11, 5), day(2, 9)),
    seen(AREA.general, day(1, 16, 40), day(3, 9)),
    seen(AREA.platform, day(2, 15, 20), day(5, 9)),
    seen('wk_partners', ago(60), null),
    seen('wk_teardown', day(3, 12), null),
    seen('wk_webinar', day(4, 15), null),
  )

  // ---- what only this person keeps ----
  const pref = (key: string, value: unknown): PrefRow => ({ kind: 'pref', id: `${ME}:${key}`, version: 1, member: ME, key, value })
  rows.push(
    pref('areaOrder', [AREA.gtm, AREA.billing, AREA.platform, AREA.general]),
    pref('recent', [
      { work: 'wk_partners', at: iso(ago(72)), why: 'said' },
      { work: 'wk_pricing', at: iso(ago(150)), why: 'focus' },
      { work: 'wk_webhooks', at: iso(day(1, 17, 40)), why: 'focus' },
      { work: 'wk_outbound', at: iso(day(1, 10, 48)), why: 'said' },
      { work: 'wk_coldstart', at: iso(day(1, 10, 5)), why: 'said' },
    ]),
  )

  // More asks, for "Needs you".
  addNeeds(rows, now)

  return rows
}
