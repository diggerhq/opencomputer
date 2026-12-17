import type { Ask, AskRow, Row, SessionRow, WorkRow } from '@opencomputer/sdk/computer'
import { ME } from './areas-fixture'

// More of the morning for "Needs you" (design 025 section 5.4): asks of both
// kinds across the areas, one of each harness kind (an approval is in the
// fixture already; a plan and a secret are here), and asks that closed this
// week for "Earlier". `addNeeds` adds them to the demo's rows (areas-demo.ts)
// and edits the sessions and work it names in place; the tests' fixture
// stays as it is.

const MIN = 60_000

export function addNeeds(rows: Row[], now: number): void {
  const iso = (t: number) => new Date(t).toISOString()
  const ago = (minutes: number) => now - minutes * MIN
  const day = (days: number, h: number, m = 0) => {
    const d = new Date(now)
    d.setDate(d.getDate() - days)
    d.setHours(h, m, 0, 0)
    return d.getTime()
  }

  const ask = (id: string, a: Partial<AskRow> & Pick<AskRow, 'sessionId' | 'line' | 'why' | 'type'>): AskRow =>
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
    })

  rows.push(
    // Something to provide, as a file.
    ask('ask_ramp_questionnaire', {
      workId: 'wk_partners',
      sessionId: 'cs_partners',
      type: 'provide',
      accepts: 'file',
      line: "Upload Ramp's security questionnaire with your answers",
      why: 'Their procurement will not book the pilot without it. I filled in the 41 questions the trust page answers; 9 need you.',
      openedAt: iso(ago(64)),
    }),
    // A choice in Platform.
    ask('ask_coldstart_fleet', {
      workId: 'wk_coldstart',
      sessionId: 'cs_coldstart',
      type: 'choose',
      line: 'Profile on the staging fleet or on one production host?',
      why: 'The traces so far are from a laptop; the next pass needs real hardware.',
      options: [
        { id: 'staging', label: 'Staging fleet', detail: 'No customer traffic; numbers run about 15% slow' },
        { id: 'prod', label: 'One production host', detail: 'Real numbers; the host is drained for an hour' },
      ],
      recommend: 'staging',
      openedAt: iso(ago(26)),
    }),
    // Something to provide, as text.
    ask('ask_offsite_dates', {
      workId: 'wk_offsite',
      sessionId: 'cs_offsite',
      type: 'provide',
      accepts: 'text',
      line: 'Which dates work for the venue visit in Lisbon?',
      why: 'The venue holds the 12 to 14 March block until Friday; Tomás can go any day next week.',
      openedAt: iso(ago(95)),
    }),
    // Closed this week: answered with words, withdrawn, and void.
    ask('ask_soc2_date', {
      workId: 'wk_partners',
      sessionId: 'cs_partners',
      type: 'provide',
      accepts: 'text',
      line: 'When is the SOC 2 Type II report due?',
      why: 'Vanta asked for it on the call.',
      state: 'answered',
      answer: { text: 'Mid-February, the auditor confirmed 14 Feb' },
      answeredBy: ME,
      openedAt: iso(day(2, 11)),
      closedAt: iso(day(2, 11, 40)),
    }),
    ask('ask_teardown_paid', {
      workId: 'wk_teardown',
      sessionId: 'cs_teardown',
      type: 'choose',
      line: "Pay for E2B's Pro tier to benchmark it?",
      why: 'The free tier caps sandboxes at one hour.',
      options: [
        { id: 'pay', label: 'Pay for one month', detail: '$150' },
        { id: 'skip', label: 'Benchmark the free tier only' },
      ],
      recommend: 'skip',
      state: 'withdrawn',
      openedAt: iso(day(3, 10)),
      closedAt: iso(day(3, 10, 50)),
    }),
    ask('ask_casestudy_move', {
      workId: 'wk_casestudy',
      sessionId: 'cs_casestudy',
      type: 'choose',
      line: "Move 'Case study: the Fly.io migration' to General?",
      why: 'Nobody in GTM has touched it for three weeks.',
      options: [
        { id: 'move', label: 'Move it' },
        { id: 'keep', label: 'Keep it in GTM' },
      ],
      recommend: 'move',
      state: 'void',
      answer: { choice: 'move' },
      answeredBy: ME,
      voidReason: 'it had lapsed before the move went through',
      openedAt: iso(day(4, 9)),
      closedAt: iso(day(4, 9, 20)),
    }),
  )

  // The harness asks: a plan to approve and a secret to give.
  const session = (id: string) => rows.find((r): r is SessionRow => r.kind === 'session' && r.id === id)
  const work = (id: string) => rows.find((r): r is WorkRow => r.kind === 'work' && r.id === id)
  const harness = (a: Partial<Ask> & Pick<Ask, 'id' | 'sessionId' | 'turnId' | 'kind'>): Ask => ({
    status: 'open',
    createdAt: iso(ago(10)),
    closedAt: null,
    closedBy: null,
    answer: null,
    approval: null,
    question: null,
    secret: null,
    ...a,
  })

  const plan = harness({
    id: 'hask_firecracker_plan',
    sessionId: 'cs_firecracker',
    turnId: 'tn_firecracker_2',
    kind: 'approval',
    createdAt: iso(ago(14)),
    approval: {
      toolName: 'ExitPlanMode',
      title: 'Review the plan for the Firecracker 1.9 upgrade',
      input: {
        plan: [
          '## Firecracker 1.9 upgrade',
          '',
          'Two breaking changes affect us: the snapshot format moves to v5, and `mem_size_mib` is now required on restore.',
          '',
          '1. Bump the runner image to Firecracker 1.9.1 behind the `fc19` flag.',
          '2. Write `mem_size_mib` on every restore call; it is already in the snapshot manifest.',
          '3. Convert the 1,240 warm snapshots to v5 in the background, 50 at a time.',
          '4. Turn the flag on for the staging fleet, then 10% of production for a day.',
          '5. Remove the v4 code path once no v4 snapshot is left.',
          '',
          'Rollback at any step is turning the flag off; v4 snapshots stay until step 5.',
        ].join('\n'),
      },
    },
  })
  const fc = session('cs_firecracker')
  if (fc) Object.assign(fc, { asks: [plan], status: 'waiting', activeTurnId: 'tn_firecracker_2', lastActiveAt: iso(ago(14)) })
  const fcw = work('wk_firecracker')
  if (fcw) Object.assign(fcw, { stands: 'Plan written: two breaking changes, a flag, a staged rollout', stateAt: iso(ago(14)) })

  const secret = harness({
    id: 'hask_taxid_secret',
    sessionId: 'cs_taxid',
    turnId: 'tn_taxid_3',
    kind: 'secret',
    createdAt: iso(ago(9)),
    secret: {
      name: 'VATSTACK_API_KEY',
      title: 'Needs the Vatstack API key',
      purpose: 'To check EU VAT IDs against VIES with retries; the free VIES endpoint times out under load.',
    },
  })
  const tax = session('cs_taxid')
  if (tax) Object.assign(tax, { asks: [secret], status: 'waiting', activeTurnId: 'tn_taxid_3', lastActiveAt: iso(ago(9)) })
  const taxw = work('wk_taxid')
  if (taxw) Object.assign(taxw, { stands: 'Validation written; it needs a key to call the VAT service', stateAt: iso(ago(9)) })

  // The approval of the fixture reads its command as a Bash call does.
  const pdf = session('cs_invoicepdf')
  const approval = pdf?.asks.find((a) => a.id === 'hask_invoicepdf_1')
  if (approval?.approval)
    approval.approval = {
      ...approval.approval,
      alwaysAllows: 'npm run backfill',
      input: { command: 'npm run backfill -- --month 2026-11 --replica', description: 'Run the November backfill against the billing replica', cwd: '~/billing' },
    }
}
