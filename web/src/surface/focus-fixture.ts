import type { Actor, ApiEvent, AreaRow, Ask, OpRow, ResultRow, Row, SessionRow, Subagent } from '@opencomputer/sdk/computer'
import { AREA, ME, NAME } from './areas-fixture'
import { newSessionRow } from './store/area-rows'

// What the demo of focus adds to the fixture of areas and work
// (`areas-fixture.ts`): the instructions each area holds its sessions to, the
// line or reason each piece of work was started from, the helpers of the
// partner calls, and the logs of the sessions, so a conversation in focus reads
// as a real one. Two pieces of work have full logs (the partner calls and the
// webhook retries); every other one is drawn from its rows. Times are set
// against `now`, as the fixture's are.

const MIN = 60_000

const INSTRUCTIONS: Record<string, string> = {
  [AREA.gtm]: [
    'Write to prospects as Maya, in plain words: no "excited", no "synergy", no exclamation marks.',
    'Never email a lead a third time without a reply; tell me instead.',
    'partners/tracker.csv is the record of every design partner. Keep it current after each call.',
    'Ask before promising a discount, a feature or a date.',
  ].join('\n'),
  [AREA.billing]: [
    'Nothing reaches production billing without a pull request I have approved.',
    'Run anything that writes against the billing replica first, never the primary.',
    'Amounts are integers in cents everywhere; never floats.',
    'Priya owns invoice.finalized until her refactor lands. Do not change it.',
  ].join('\n'),
  [AREA.platform]: [
    'Measure before and after every change; put the numbers in the pull request.',
    'p95 on the cold-start dashboard is the number that counts, not the mean.',
    'Do not restart the shared staging cluster during working hours in Lisbon.',
  ].join('\n'),
  [AREA.general]: 'Keep anything about people or salaries out of shared documents.',
}

// The rows focus adds or changes: given the fixture's rows, the same rows with
// the areas' instructions, plus the helpers, results and start records below.
export function withFocus(rows: Row[], now: number): Row[] {
  const iso = (t: number) => new Date(t).toISOString()
  const ago = (minutes: number) => now - minutes * MIN
  const day = (days: number, h: number, m = 0) => {
    const d = new Date(now)
    d.setDate(d.getDate() - days)
    d.setHours(h, m, 0, 0)
    return d.getTime()
  }
  const owner = { id: ME, name: NAME }
  const out = rows.map((r): Row => {
    if (r.kind === 'area') return { ...r, instructions: INSTRUCTIONS[r.id] ?? r.instructions } satisfies AreaRow
    // The partner calls' turn is running now; the webhook retries watch their soak test.
    if (r.kind === 'session' && r.id === 'cs_partners') return { ...r, lastActiveAt: iso(ago(3)), lastSeq: 0 }
    if (r.kind === 'session' && r.id === 'cs_partners_h1')
      return { ...r, createdAt: iso(ago(68)), lastActiveAt: iso(ago(1)), agentTitle: r.title }
    return r
  })

  const helper = (id: string, title: string, at: number, s: Partial<SessionRow>): SessionRow => ({
    ...newSessionRow({ id, title, owner, at, workId: 'wk_partners', parentSession: 'cs_partners', part: 'helper', model: 'claude-sonnet-4-5' }),
    version: 1,
    agentTitle: title,
    ...s,
  })
  const turn = (id: string, at: number) => ({ id, status: 'completed' as const, endedAt: iso(at), text: null, error: null, reason: null, forced: null })
  out.push(
    // Closed before the person last looked: no row above the box.
    helper('cs_partners_h0', 'Shortlist the HN launch sign-ups', day(12, 10, 2), {
      lastActiveAt: iso(day(12, 10, 5)),
      lastTurn: turn('tn_partners_h0', day(12, 10, 5)),
      lastText: '18 teams fit: platform or infra teams of 20 to 400 people who ran more than 50 sandboxes in their first week.',
    }),
    // Finished since the person last looked.
    helper('cs_partners_h2', 'Prep the Retool call brief', ago(68), {
      lastActiveAt: iso(ago(14)),
      lastTurn: turn('tn_partners_h2', ago(14)),
      lastText:
        'Brief is ready: Retool runs about 1,400 internal apps on its own agent runtime and wants per-tenant sandboxes. Three questions for the call are at the end.',
    }),
    // Stopped, and said why.
    helper('cs_partners_h3', 'Book a slot with Vercel DevRel', ago(68), {
      lastActiveAt: iso(ago(26)),
      lastTurn: turn('tn_partners_h3', ago(26)),
      lastText: 'BLOCKED: their DevRel inbox auto-replies until 6 January. I need a named person there to write to.',
    }),
  )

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
  out.push(
    result('res_partners_retool', 'cs_partners_h2', 'document', 'Retool call brief', 'partners/retool-brief.md', ago(15)),
    result('res_partners_agenda', 'cs_partners', 'document', 'Design-partner call agenda', 'partners/call-agenda.md', day(10, 14, 31)),
    result('res_webhooks_soak', 'cs_webhooks', 'preview', 'Soak test dashboard', 'https://grafana.example.com/d/webhook-soak', ago(118), 'running'),
  )

  // Where each piece of work came from (5.5, the head): a line said to the area, or the area's own reason.
  const start = (id: string, at: number, o: Partial<OpRow>): OpRow =>
    ({
      kind: 'op',
      id,
      version: 1,
      at,
      name: 'work.start' as OpRow['name'],
      inverse: null,
      fields: null,
      sessionId: null,
      trackId: null,
      atSeq: null,
      undoneBy: null,
      ...o,
    }) as OpRow
  out.push(
    start('op_partners_start', day(12, 10), {
      by: 'cs_gtm',
      workId: 'wk_partners',
      areaId: AREA.gtm,
      cause: { session: 'cs_gtm', turn: 'tn_gtm_partners' },
      args: {
        title: 'Design-partner calls',
        said: 'we need ten design partners on calls before January. start with the teams that signed up from the HN launch',
        saidBy: ME,
        reply: 'Started Design-partner calls: it shortlists the HN sign-ups first, then books calls, ten by January.',
        brief: BRIEF.partners,
      },
    }),
    start('op_webhooks_start', day(3, 15), {
      by: 'cs_billing',
      workId: 'wk_webhooks',
      areaId: AREA.billing,
      args: {
        title: 'Stripe webhook retries',
        reason: 'Stripe reported 31 failed webhook deliveries during Tuesday’s 40-minute outage, and four invoices were never marked paid.',
        brief: BRIEF.webhooks,
      },
    }),
    // Decided: what the partner calls settled themselves.
    start('op_partners_deck', ago(46), {
      name: 'work.decided' as OpRow['name'],
      by: 'cs_partners',
      workId: 'wk_partners',
      areaId: AREA.gtm,
      why: 'You asked for the new deck on the Retool call; the October one still shows the old pricing.',
      args: { line: 'sent every open invite the December deck, not the October one' },
      inverse: { name: 'work.decided' },
    }),
    start('op_partners_slots', day(2, 16, 20), {
      name: 'work.decided' as OpRow['name'],
      by: 'cs_partners',
      workId: 'wk_partners',
      areaId: AREA.gtm,
      why: 'Your calendar has no calls before 10:00 or after 17:00 Lisbon time.',
      args: { line: 'offered call slots between 10:00 and 17:00 Lisbon time only' },
      inverse: { name: 'work.decided' },
    }),
  )
  // What the partner calls ask: the helper that is stopped needs a person at Vercel.
  out.push({
    kind: 'ask',
    id: 'ask_partners_vercel',
    version: 1,
    workId: 'wk_partners',
    areaId: null,
    sessionId: 'cs_partners',
    forMember: ME,
    by: 'cs_partners',
    source: 'agent',
    type: 'choose',
    cause: null,
    line: 'Vercel’s DevRel inbox is away until 6 January. Write to Lee Robinson directly?',
    why: 'Without a named person, Vercel misses the January deadline.',
    options: [
      { id: 'lee', label: 'Write to Lee', detail: 'Four lines, from your address, with the booking link' },
      { id: 'wait', label: 'Wait for 6 January' },
    ],
    accepts: null,
    recommend: 'lee',
    state: 'open',
    answer: null,
    answeredBy: null,
    voidReason: null,
    openedAt: iso(ago(25)),
    closedAt: null,
  })
  return out
}

const BRIEF = {
  partners: `**Goal.** Ten design partners have had a first call with us before 1 January.

**Who.** Teams that signed up after the HN launch post. A good partner runs agents in production today, has a platform or infra team of 20 to 400 people, and will give us an hour every two weeks.

**How.**
- Shortlist from the sign-ups; check each team's usage in the first week.
- Write from Maya's address, short and plain. One follow-up, then tell Maya.
- Book 30-minute calls with the agenda in partners/call-agenda.md.
- Keep partners/tracker.csv current after every reply and call.

**Done when** ten teams are marked "call held" in the tracker.`,
  webhooks: `**Goal.** No invoice event is lost or applied twice when our webhook endpoint is down.

**Known.** During Tuesday's outage (14:02 to 14:41) Stripe's deliveries failed 31 times. Four invoice.paid events were never applied, so four customers saw an unpaid invoice.

**Scope.**
- Make every handler idempotent on the Stripe event id.
- Retry failed events with backoff, and send what still fails somewhere a person sees it.
- Do not change invoice.finalized: Priya is refactoring it.

**Done when** a soak test that drops a fifth of deliveries loses nothing and applies nothing twice, and the change is merged.`,
}

// ---- the logs ----

type Ev = Omit<ApiEvent, 'id' | 'seq' | 'sessionId'>

// One session's log, written turn by turn against a clock that moves as each
// step takes its time.
function journal(sid: string) {
  const events: Ev[] = []
  let t = 0
  let turnId: string | null = null
  let n = 0
  const me: Actor = { id: ME, name: NAME, via: 'web', client: null }
  const platform: Actor = { id: 'platform', name: null, via: 'platform', client: null }
  const at = () => new Date(t).toISOString()
  const push = (type: string, data: Record<string, unknown>, o: { actor?: Actor | null; turn?: string | null } = {}) =>
    events.push({ type, turnId: o.turn === undefined ? turnId : o.turn, actor: o.actor ?? null, createdAt: at(), data })
  const wait = (ms: number) => {
    t += ms
  }
  const j = {
    // A turn: what started it, then its body, then its end unless it is still running.
    turn(id: string, start: number, input: { text: string; by: 'me' | 'platform' }, body: () => void, o: { open?: boolean } = {}) {
      t = start
      turnId = id
      push('message.received', { input: input.text }, { actor: input.by === 'me' ? me : platform })
      push('session.status_changed', { from: 'idle', to: 'running' }, { turn: null })
      wait(400)
      push('turn.started', { turn: { trigger: 'message' } })
      body()
      if (o.open) return
      wait(300)
      push('turn.completed', {})
      push('session.status_changed', { from: 'running', to: 'idle' }, { turn: null })
      turnId = null
    },
    think(ms: number, text = '') {
      wait(ms)
      push('reasoning.completed', { text, redacted: !text, durationMs: ms })
    },
    tool(title: string, ms: number, o: { tool?: string; failed?: boolean; running?: boolean } = {}) {
      const callId = `${sid}_c${++n}`
      push('tool.started', { callId, toolName: o.tool ?? 'Bash', title, parentCallId: null })
      if (o.running) return
      wait(ms)
      push(o.failed ? 'tool.failed' : 'tool.completed', { callId, toolName: o.tool ?? 'Bash', title, parentCallId: null })
    },
    say(text: string) {
      wait(1200)
      push('message.completed', { blockId: `${sid}_b${++n}`, parentCallId: null, text })
    },
    // A sub-agent of the harness: it lives inside this turn and is drawn folded in it.
    sub(name: string, steps: string[], result: string, agentType = 'general-purpose') {
      const callId = `${sid}_c${++n}`
      const id = `sa_${sid}_${n}`
      const started = t
      const base: Subagent = {
        id,
        sessionId: sid,
        turnId: turnId ?? '',
        callId,
        name,
        agentType,
        background: false,
        status: 'running',
        activity: null,
        toolCalls: 0,
        tokens: 0,
        createdAt: at(),
        endedAt: null,
        durationMs: null,
        result: null,
        resultTruncated: false,
        error: null,
        stoppedBy: null,
      }
      push('tool.started', { callId, toolName: 'Task', title: name, parentCallId: null })
      push('subagent.started', { subagent: base })
      steps.forEach((title, i) => {
        const c = `${callId}_${i}`
        push('tool.started', { callId: c, toolName: 'Read', title, parentCallId: callId, subagentId: id })
        wait(2500 + ((i * 977) % 4000))
        push('tool.completed', { callId: c, toolName: 'Read', title, parentCallId: callId, subagentId: id })
      })
      wait(1500)
      push('subagent.ended', {
        subagent: { ...base, status: 'completed', toolCalls: steps.length, tokens: 18_000 + steps.length * 2_100, endedAt: at(), durationMs: t - started, result },
      })
      push('tool.completed', { callId, toolName: 'Task', title: name, parentCallId: null })
    },
    // An ask of the harness, answered where it was asked.
    question(id: string, text: string, options: string[], chose: string, after: number) {
      const ask: Ask = {
        id,
        sessionId: sid,
        turnId: turnId ?? '',
        kind: 'question',
        status: 'open',
        createdAt: at(),
        closedAt: null,
        closedBy: null,
        answer: null,
        approval: null,
        question: { questions: [{ id: 'q1', header: 'Choose', text, options: options.map((label) => ({ label })), multiSelect: false }] },
        secret: null,
      }
      push('ask.opened', { ask })
      wait(after)
      push('ask.closed', {
        ask: { ...ask, status: 'answered', closedAt: at(), closedBy: me, answer: { answers: [{ questionId: 'q1', choices: [chose], text: null }] } },
      })
    },
    // A line from the product, not a message anyone typed.
    note(text: string, when?: number) {
      if (when !== undefined) t = when
      push('track.note', { text }, { turn: null })
    },
    done(): ApiEvent[] {
      return events.map((e, i) => ({ ...e, id: `ev_${sid}_${i + 1}`, seq: i + 1, sessionId: sid }))
    },
  }
  return j
}

export function focusLogs(rows: readonly Row[], now: number): Record<string, ApiEvent[]> {
  const ago = (minutes: number) => now - minutes * MIN
  const day = (days: number, h: number, m = 0) => {
    const d = new Date(now)
    d.setDate(d.getDate() - days)
    d.setHours(h, m, 0, 0)
    return d.getTime()
  }
  const logs: Record<string, ApiEvent[]> = {}

  // ---- Design-partner calls (GTM): started from a line said to GTM ----
  {
    const j = journal('cs_partners')
    j.turn('tn_partners_1', day(12, 10, 1), { text: BRIEF.partners, by: 'platform' }, () => {
      j.think(2400)
      j.tool('Read `partners/tracker.csv`', 900, { tool: 'Read' })
      j.tool('Query sign-ups since the HN launch post (212 rows)', 3100)
      j.sub(
        'Shortlist the HN launch sign-ups',
        ['Read `signups-hn-launch.csv`', 'Query first-week sandbox usage by org', 'Look up team sizes on LinkedIn', 'Score 212 teams against the brief'],
        '18 teams fit: platform or infra teams of 20 to 400 people who ran more than 50 sandboxes in their first week. Ranked list in the tracker.',
      )
      j.say(`I went through the 212 teams that signed up after the HN post. **18 fit the brief**: platform or infra teams of 20 to 400 people who ran more than 50 sandboxes in their first week.

The strongest six, by first-week usage:

| Team | Sandboxes, week one | Who signed up |
|---|---|---|
| Ramp | 1,240 | Staff engineer, payments infra |
| Linear | 890 | Head of platform |
| Retool | 760 | Eng manager, AI apps |
| Vanta | 610 | Platform lead |
| Replit | 540 | Unknown (a shared inbox) |
| Vercel | 410 | DevRel |

I'm writing to the top twelve now from your address, one short note each, and adding all 18 to the tracker.`)
      j.tool('Draft 12 intro emails', 6200)
      j.tool('Send 12 emails from maya@opencomputer.dev', 4100)
      j.tool('Update `partners/tracker.csv`: 18 rows added', 700, { tool: 'Edit' })
      j.say('Sent. Each note is four lines: what we saw in their usage, what a design partner gets, and a link to book 30 minutes. I will follow up once, on Friday, with anyone who has not replied.')
    })
    j.turn('tn_partners_2', day(10, 14, 20), { text: 'Linear replied, they can do Thursday 3pm. can you send them the invite and a short agenda?', by: 'me' }, () => {
      j.think(1100)
      j.tool('Check Maya’s calendar for Thursday 15:00', 800)
      j.tool('Create event: Linear × OpenComputer, Thu 15:00–15:30', 1300)
      j.tool('Write `partners/call-agenda.md`', 2600, { tool: 'Write' })
      j.say(`Invite sent to Nan at Linear for Thursday 15:00, with this agenda:

1. How they run agents today, and where it hurts (10 min)
2. A five-minute demo of snapshot and resume
3. What a pilot would need to prove (10 min)
4. Next step and who owns it

I saved the agenda as a template, so every call this month uses the same one.`)
    })
    j.turn('tn_partners_3', day(7, 9, 10), { text: 'Retool and Vanta both want to talk next week. send the invites', by: 'me' }, () => {
      j.think(900)
      j.question('hq_partners_deck', 'Which deck should go with the invites?', ['October deck (the one Linear saw)', 'December draft, with the pricing slide'], 'October deck (the one Linear saw)', 4 * MIN)
      j.tool('Create event: Retool × OpenComputer, Tue 11:00', 1200)
      j.tool('Create event: Vanta × OpenComputer, Wed 16:30', 1100)
      j.tool('Attach `decks/2026-10-partners.pdf` to both', 600)
      j.say('Both invites are out with the October deck. Retool is Tuesday 11:00, Vanta Wednesday 16:30. Linear went well, by the way: Nan asked for a pilot workspace, which I set up and noted in the tracker. That makes **one of ten** with a call held.')
    })
    j.turn('tn_partners_4', day(4, 16, 0), { text: 'Weekly check-in: write the partner update and say where things stand.', by: 'platform' }, () => {
      j.think(1600)
      j.tool('Read `partners/tracker.csv`', 500, { tool: 'Read' })
      j.tool('Draft the partner update email', 5200)
      j.say('The partner update is drafted: three calls held (Linear, Retool, Vanta), two pilots asked for, and the snapshot API changes they asked about. I asked you whether it goes out Monday or Tuesday.')
    })
    j.note('You answered: **Monday 09:00**', day(3, 18, 0))
    j.turn('tn_partners_5', day(3, 18, 0) + 2000, { text: 'The person answered: Monday 09:00.', by: 'platform' }, () => {
      j.tool('Schedule the partner update for Monday 09:00', 900)
      j.say('Scheduled for Monday 09:00 to all three.')
    })
    j.note('**Said to GTM** at 09:48: “Ramp said yes on the call, they want SSO before a pilot though”', ago(74))
    j.turn('tn_partners_6', ago(73), { text: 'Ramp said yes on the call, they want SSO before a pilot though', by: 'platform' }, () => {
      j.think(1300)
      j.tool('Update `partners/tracker.csv`: Ramp, call held, pilot needs SSO', 600, { tool: 'Edit' })
      j.tool('Send Platform a request: SSO estimate for Ramp', 1500)
      j.say(`Ramp is in: **three of ten** now have a call held (Linear, Vanta, Ramp). Their one condition for a pilot is SSO, so I asked Platform for an estimate and moved Ramp's follow-up to Tuesday, after it is due.

Four more teams have slots this week. To keep them moving I started three helpers:
- one to find a real contact at Replit (their sign-up came from a shared inbox),
- one to prepare a brief for Thursday's Retool call,
- one to get Vercel's DevRel team onto the calendar.`)
    })
    j.note('Started 3 helpers: Find the right contact at Replit · Prep the Retool call brief · Book a slot with Vercel DevRel', ago(71))
    j.turn('tn_partners_8', ago(31), { text: 'use the new deck for the Retool call', by: 'me' }, () => {
      j.think(700)
      j.tool('Replace the attachment on the Retool invite with `decks/2026-12-partners.pdf`', 1100)
      j.say('Will do. The Retool invite now carries the December deck.')
    })
    j.turn('tn_partners_9', ago(4), { text: 'Two helpers reported: the Retool brief is ready; Vercel is blocked on a contact.', by: 'platform' }, () => {
      j.think(1900, 'The Retool brief is in. Vercel is blocked until someone gives a name; I should not email their shared inbox a third time. Next: Ramp needs the SSO estimate, which Platform sent an hour ago.')
      j.tool('Read `partners/retool-brief.md`', 600, { tool: 'Read' })
      j.tool('Read Platform’s reply: SSO estimate', 700, { tool: 'Read' })
      j.say('The Retool brief is ready and linked on the invite. Vercel is stuck: their DevRel inbox auto-replies until 6 January, so I need a name there before writing again. Platform estimates SSO at **two weeks**; I am drafting the note to Ramp now.')
      j.tool('Draft the follow-up to Ramp with the SSO estimate', 0, { running: true })
    }, { open: true })
    logs.cs_partners = j.done()
  }

  // The helpers' own logs, for the in-depth view.
  {
    const j = journal('cs_partners_h0')
    j.turn('tn_partners_h0', day(12, 10, 2), { text: 'Shortlist the teams that signed up after the HN launch post against the design-partner brief.', by: 'platform' }, () => {
      j.tool('Read `signups-hn-launch.csv`', 1200, { tool: 'Read' })
      j.tool('Query first-week sandbox usage by org', 2800)
      j.tool('Look up team sizes on LinkedIn', 9000, { tool: 'WebFetch' })
      j.say('18 teams fit: platform or infra teams of 20 to 400 people who ran more than 50 sandboxes in their first week.')
    })
    logs.cs_partners_h0 = j.done()
  }
  {
    const j = journal('cs_partners_h1')
    j.turn('tn_partners_h1', ago(68), { text: 'Find a named person at Replit who owns their agent infrastructure. Their sign-up came from infra@replit.com.', by: 'platform' }, () => {
      j.tool('Search LinkedIn: Replit, platform and infrastructure', 9000)
      j.tool('Read the Replit engineering blog: “How we run 1M sandboxes”', 6000, { tool: 'WebFetch' })
      j.say('Two people wrote the sandbox posts on their blog. Checking which one still works there.')
      j.tool('Searching LinkedIn for Replit’s platform leads', 0, { running: true })
    }, { open: true })
    logs.cs_partners_h1 = j.done()
  }
  {
    const j = journal('cs_partners_h2')
    j.turn('tn_partners_h2', ago(68), { text: 'Prepare a one-page brief for Thursday’s call with Retool.', by: 'platform' }, () => {
      j.tool('Read Retool’s sign-up and first-week usage', 1500, { tool: 'Read' })
      j.tool('Read retool.com/blog posts on Retool AI', 12000, { tool: 'WebFetch' })
      j.tool('Write `partners/retool-brief.md`', 8000, { tool: 'Write' })
      j.say('Brief is ready: Retool runs about 1,400 internal apps on its own agent runtime and wants per-tenant sandboxes. Three questions for the call are at the end.')
    })
    logs.cs_partners_h2 = j.done()
  }
  {
    const j = journal('cs_partners_h3')
    j.turn('tn_partners_h3', ago(68), { text: 'Get Vercel’s DevRel team onto the calendar for a design-partner call.', by: 'platform' }, () => {
      j.tool('Send a note to devrel@vercel.com', 2000)
      j.tool('Read the auto-reply', 500, { tool: 'Read' })
      j.say('BLOCKED: their DevRel inbox auto-replies until 6 January. I need a named person there to write to.')
    })
    logs.cs_partners_h3 = j.done()
  }

  // ---- Stripe webhook retries (Billing): started by the area itself ----
  {
    const j = journal('cs_webhooks')
    j.turn('tn_webhooks_1', day(3, 15, 1), { text: BRIEF.webhooks, by: 'platform' }, () => {
      j.think(3100)
      j.tool('Read `billing/webhooks/stripe.ts`', 700, { tool: 'Read' })
      j.tool('Search logs for `webhook_delivery_failed` since Tuesday 14:00', 4200)
      j.tool('List failed deliveries from the Stripe events API', 2600)
      j.sub(
        'Check every Stripe handler for idempotency',
        ['Read `handlers/invoice-paid.ts`', 'Read `handlers/invoice-finalized.ts`', 'Read `handlers/charge-refunded.ts`', 'Read `handlers/customer-updated.ts`', 'Grep for writes outside a transaction'],
        'Four of eleven handlers apply an event twice if it is delivered twice: invoice.paid (credits the balance again), charge.refunded, customer.subscription.updated and payment_method.attached.',
        'Explore',
      )
      j.say(`Here is what happened on Tuesday. Our endpoint returned 502 for 39 minutes; Stripe retried each event, but our handler gave up after its first failure and **never asked again**. 31 deliveries failed, and four of them were \`invoice.paid\`, which is why four customers saw an unpaid invoice.

There is a second problem behind the first. Four of our eleven handlers are not idempotent, so a retry can apply the same event twice. \`invoice.paid\` would credit the balance twice.

My plan:
1. Record each Stripe event id before handling it, and skip any id already applied.
2. Retry failed events from our side with backoff, instead of relying on Stripe's.
3. Send anything that still fails to a place a person sees.
4. Replay the four lost invoice.paid events once 1 is in.

I will not touch \`invoice.finalized\`, as the brief says.`)
    })
    j.turn('tn_webhooks_2', day(3, 15, 40), { text: 'go ahead. replay the four lost ones first though, the customers are already writing to support', by: 'me' }, () => {
      j.think(1400)
      j.tool('Replay 4 invoice.paid events against the billing replica', 3800)
      j.tool('Compare replica balances with Stripe for the 4 customers', 2200)
      j.tool('Replay 4 invoice.paid events in production', 3100)
      j.say('The four invoices are paid now, in production as well as on the replica, and the balances match Stripe. I told support in #billing-support so they can answer the customers. Starting on the handlers.')
      j.tool('Add `stripe_events` table with a unique event id', 2900, { tool: 'Edit' })
      j.tool('Wrap the 4 handlers in an idempotent apply', 9400, { tool: 'Edit' })
      j.tool('Run `pnpm test billing/webhooks`', 11000, { failed: true })
      j.think(2100, 'charge.refunded test expects two ledger rows for a partial refund then a full refund; those are two different events, so the dedupe key must be the event id, not the charge id.')
      j.tool('Key the dedupe on event id, not charge id', 1600, { tool: 'Edit' })
      j.tool('Run `pnpm test billing/webhooks`', 10400)
      j.say('All four handlers are idempotent on the Stripe event id. One test failed on the way: I had first keyed charge.refunded on the charge, which merged a partial and a full refund into one. Keyed on the event id now; **42 tests pass**.')
    })
    j.turn('tn_webhooks_3', day(2, 10, 0), { text: 'Continue: retries and the dead-letter path.', by: 'platform' }, () => {
      j.think(1700)
      j.tool('Write `billing/webhooks/retry.ts`', 7800, { tool: 'Write' })
      j.question(
        'hq_webhooks_dlq',
        'Where should an event go when every retry has failed?',
        ['Slack #billing-alerts, with a link to replay it', 'A table we review every Monday', 'Page whoever is on call'],
        'Slack #billing-alerts, with a link to replay it',
        11 * MIN,
      )
      j.tool('Post dead-lettered events to #billing-alerts with a replay link', 4300, { tool: 'Edit' })
      j.say('Failed events now retry from our side at 1, 5, 15 and 60 minutes, then once an hour. Anything still failing after 24 hours goes to #billing-alerts with a one-click replay.')
    })
    j.note('Decided: capped retry backoff at one hour, not six · Stripe gives up on an event after three days; six-hour gaps would use most of them', day(1, 9, 50))
    j.turn('tn_webhooks_4', day(1, 9, 52), { text: 'Continue.', by: 'platform' }, () => {
      j.tool('Run `pnpm test billing`', 24000)
      j.tool('Start helper: Check the ledger for double-applied events', 1200, { tool: 'Helper' })
      j.tool('Open pull request #419: Idempotent webhook retries', 2400)
      j.say('Pull request #419 is open: idempotent handlers, our own retries, and the dead-letter path, with 31 new tests. Next is a soak test on staging before I ask to turn it on.')
    })
    j.turn('tn_webhooks_5', ago(122), { text: 'Continue with the soak test.', by: 'platform' }, () => {
      j.tool('Deploy branch `webhook-retries` to staging', 46000)
      j.tool('Start a 4-hour soak: replay 10,000 events, drop 20% of deliveries', 3000)
      j.say(`The soak test is running on staging and halfway through.

- **Two hours in:** 5,012 events sent, 1,003 deliveries dropped on purpose.
- **Lost:** 0. **Applied twice:** 0.
- Slowest recovery so far: 61 minutes, for an event dropped at every retry until the hourly one.

For the last two hours it needs real traffic, so I asked you whether to turn the new path on for 5% of orgs.`)
    })
    j.turn('tn_webhooks_6', ago(38), { text: 'Keep watching the soak test.', by: 'platform' }, () => {
      j.tool('Read soak metrics at 2h 30m', 900, { tool: 'Read' })
      j.tool('Start helper: Replay last week’s Stripe events', 1200, { tool: 'Helper' })
      j.tool('Watch the soak dashboard until the 4-hour mark', 0, { running: true })
    }, { open: true })
    logs.cs_webhooks = j.done()
  }

  // ---- every other piece of work: drawn from its rows ----
  const sessions = new Map(rows.filter((r): r is SessionRow => r.kind === 'session').map((s) => [s.id, s]))
  for (const r of rows) {
    if (r.kind !== 'work' || logs[r.sessionId]) continue
    const s = sessions.get(r.sessionId)
    const j = journal(r.sessionId)
    const created = Date.parse(r.createdAt)
    j.turn(`tn_${r.id}_0`, created, { text: `Work: ${r.title ?? ''}\n\n${r.aim ?? ''}`, by: 'platform' }, () => {
      j.think(1800)
      j.tool('Read the area’s notes', 800, { tool: 'Read' })
      j.tool(`Plan: ${r.aim ?? r.title ?? 'the work'}`, 2400)
      j.say(r.stands ? `Starting. ${r.aim ? `The aim: ${r.aim.charAt(0).toLowerCase()}${r.aim.slice(1)}.` : ''}` : 'Starting.')
    })
    if (r.stands)
      j.turn(`tn_${r.id}_1`, Math.max(created + 3_600_000, Date.parse(r.stateAt ?? r.createdAt) - 2 * 3_600_000), { text: 'Continue.', by: 'platform' }, () => {
        j.tool('Work through the plan', 5200)
        j.say(`Where it stands: ${r.stands}.`)
      })
    const ex = s?.lastExchange
    if (ex?.reply) j.turn(ex.turnId, Date.parse(r.stateAt ?? r.createdAt) - 60_000, { text: ex.input, by: 'me' }, () => j.say(ex.reply!))
    if (r.finishLine) j.note(`✓ Finished: ${r.finishLine}`, Date.parse(r.finishedAt ?? r.stateAt ?? r.createdAt))
    // A session running now: a turn still open, on the step its row last said.
    if (s && (s.status === 'running' || s.status === 'starting'))
      j.turn(s.activeTurnId ?? `tn_${r.id}_live`, Math.max(created + 60_000, Date.parse(r.stateAt ?? r.createdAt), Date.parse(s.lastActiveAt) - 5 * 60_000), { text: 'Continue.', by: 'platform' }, () => {
        j.think(1200)
        j.tool(s.lastText ?? 'Work through the plan', 0, { running: true })
      }, { open: true })
    logs[r.sessionId] = j.done()
  }
  // An area's own session: its last exchange.
  for (const s of sessions.values()) {
    if (s.part !== 'area' || logs[s.id] || !s.lastExchange?.reply) continue
    const ex = s.lastExchange
    const j = journal(s.id)
    j.turn(ex.turnId, Date.parse(s.lastActiveAt) - 60_000, { text: ex.input, by: 'me' }, () => {
      j.think(900)
      j.say(s.lastText ?? ex.reply!)
    })
    logs[s.id] = j.done()
  }
  return logs
}

// The sessions whose log is written by hand above; the conversation host
// (sessions-live.ts) serves these before any other log of the same session.
export const FOCUS_WRITTEN = ['cs_partners', 'cs_partners_h0', 'cs_partners_h1', 'cs_partners_h2', 'cs_partners_h3', 'cs_webhooks']

// The documents the demo's results are, as a session would have written them.
export const FOCUS_FILES: Record<string, string> = {
  res_partners_retool: `# Retool call brief

**Who:** Priya Shah (platform lead) and Marco Bell (staff engineer)
**When:** Thursday, 30 minutes

## Why they fit

- 40 internal agents in production, each on a hand-rolled VM image
- They rebuild images weekly and lose a day each time
- They asked about checkpoints in our Discord twice last month

## What to learn

1. How they hand a long task between people today
2. Whether a session they can open from Slack would replace their runbook bot
3. What would stop them putting it in front of the support team

## What to offer

- A pilot workspace the day the call ends
- Weekly 20-minute check-ins for the first month
- Their logo on the design-partner page, only if they want it
`,
  res_partners_agenda: `# Design-partner call agenda

30 minutes. One of us talks, one of us writes.

| Minutes | What | Who |
| --- | --- | --- |
| 0–5 | Their work today, in their words | They |
| 5–15 | Walk one real task through a session | We drive, they steer |
| 15–25 | Where it broke, where it saved time | They |
| 25–30 | The pilot: what, who, when we next talk | We |

## After the call

- Notes into \`partners/notes/\` the same day
- The tracker row moved to *call held*
- One line in GTM: what we learned and the next step
`,
}
