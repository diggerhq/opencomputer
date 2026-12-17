import type { Row, SessionRow, Subagent, TurnSummary } from '@opencomputer/sdk/computer'
import { ME, NAME } from './areas-fixture'
import { newSessionRow } from './store/area-rows'

// The sessions the in-depth view shows beyond the fixture's (`areas-fixture.ts`):
// the helpers each piece of work started over a week, the sub-agents running
// now, one stuck helper and one failed session, so the table reads like a
// real organization's. The rows here are laid over the fixture's by id (a
// later row of the same kind and id replaces the earlier one). Every time is
// set against `now`.

const MIN = 60_000
const owner = { id: ME, name: NAME }
const MODEL = 'claude-sonnet-4-5'

// The sessions running now, and what each is doing step by step: the demo
// moves through these (sessions-live.ts), and the table's last line and the
// transcript follow.
export const LIVE: Record<string, readonly string[]> = {
  cs_coldstart: [
    'Run `perf record -g -- ./restore-bench --iters 200`',
    'Read `vmm/src/snapshot/restore.rs`',
    'Run `bpftrace -e \'kprobe:handle_mm_fault { @[comm] = count(); }\'`',
    'Grep `userfaultfd` in `vmm/src`',
    'Read `vmm/src/memory/uffd.rs`',
    'Edit `vmm/src/snapshot/restore.rs`',
    'Run `cargo bench --bench restore -- --save-baseline uffd-prefault`',
    'Run `./scripts/p95.sh restore 500`',
  ],
  cs_coldstart_h1: [
    'Run `strace -f -tt -e trace=mount ./restore-bench --iters 20`',
    'Read `rootfs/overlay.rs`',
    'Run `findmnt -o TARGET,OPTIONS -t overlay`',
    'Run `hyperfine \'./restore-bench --iters 1\' -w 3`',
  ],
  cs_webhooks: [
    'Query `select count(*) from stripe_events where processed_at is null`',
    'Read `soak/2026-12-17.log` (last 400 lines)',
    'Run `stripe trigger invoice.payment_failed --count 50`',
    'Query `select event_id, count(*) from ledger group by 1 having count(*) > 1`',
    'Read `billing/webhooks/retry.ts`',
  ],
  cs_webhooks_h1: [
    'Run `stripe events resend --since 7d --type invoice.*`',
    'Read the delivery report for 1,204 events',
    'Run `stripe events resend --since 7d --type customer.subscription.*`',
  ],
  cs_partners: [
    'Search the CRM for "Retool"',
    'Read the thread with Retool (6 emails)',
    'Draft an invite to Retool\'s platform lead',
    'Check Maya\'s calendar for Thursday and Friday',
    'Update `partners/tracker.csv`',
  ],
  cs_partners_h1: [
    'Search the web for "Replit platform engineering lead"',
    'Read replit.com/careers/infrastructure',
    'Search LinkedIn for Replit infrastructure managers',
    'Cross-check two names against the CRM',
  ],
}

export function sessionsFixture(now: number, base: readonly Row[]): Row[] {
  const iso = (t: number) => new Date(t).toISOString()
  const ago = (minutes: number) => now - minutes * MIN
  const day = (days: number, h: number, m = 0) => {
    const d = new Date(now)
    d.setDate(d.getDate() - days)
    d.setHours(h, m, 0, 0)
    return d.getTime()
  }
  const done = (id: string, at: number, text: string): TurnSummary => ({ id, status: 'completed', endedAt: iso(at), text, error: null, reason: null, forced: null })

  // A session of the fixture's, as this file sees it.
  type S = Partial<SessionRow> & { id: string; title: string; at: number; work?: string | null; parent?: string | null; last: number; text?: string | null }
  const session = (s: S): SessionRow => {
    const { id, title, at, work, parent, last, text, ...rest } = s
    return {
      ...newSessionRow({
        id,
        title,
        owner,
        at,
        workId: work ?? null,
        parentSession: parent ?? null,
        part: parent ? 'helper' : work ? 'work' : 'area',
        model: MODEL,
      }),
      version: 5,
      lastActiveAt: iso(last),
      lastText: text ?? null,
      lastTurn: text ? done(`tn_${id.slice(3)}_last`, last, text) : null,
      ...rest,
    }
  }
  const sub = (id: string, sessionId: string, name: string, at: number, activity: string, toolCalls: number): Subagent => ({
    id,
    sessionId,
    turnId: `tn_${sessionId.slice(3)}_live`,
    callId: `call_${id}`,
    name,
    agentType: 'general-purpose',
    background: false,
    status: 'running',
    activity,
    toolCalls,
    tokens: toolCalls * 2900,
    createdAt: iso(at),
    endedAt: null,
    durationMs: null,
    result: null,
    resultTruncated: false,
    error: null,
    stoppedBy: null,
  })
  const running = (sid: string) => ({ status: 'running' as const, activeTurnId: `tn_${sid.slice(3)}_live`, lastActiveAt: iso(ago(0.4)) })

  const rows: SessionRow[] = []
  // A session the fixture has: its row, with what this file changes.
  const had = new Map(base.filter((r): r is SessionRow => r.kind === 'session').map((r) => [r.id, r]))
  const patch = (id: string, p: Partial<SessionRow> & { last?: number; text?: string }): SessionRow[] => {
    const row = had.get(id)
    if (!row) return []
    const { last, text, ...rest } = p
    return [
      {
        ...row,
        version: row.version + 1,
        ...(last !== undefined && { lastActiveAt: iso(last) }),
        ...(text !== undefined && { lastText: text, lastTurn: done(`tn_${id.slice(3)}_last`, last ?? (Date.parse(row.lastActiveAt) || now), text) }),
        ...rest,
      },
    ]
  }

  // ---- the fixture's own sessions, made to read as the table needs ----
  rows.push(
    ...patch('cs_coldstart', {
      ...running('cs_coldstart'),
      lastText: 'The page-fault storm is in the first 40 ms after resume: 31,000 faults on a 512 MB guest.',
      subagents: [sub('sa_coldstart_faults', 'cs_coldstart', 'Profile page faults during restore', ago(9), 'Run `perf stat -e page-faults ./restore-bench`', 7)],
    }),
    ...patch('cs_webhooks', {
      ...running('cs_webhooks'),
      lastText: 'Soak test at 2 of 4 hours: 18,240 events, none lost, none applied twice.',
    }),
    ...patch('cs_partners', {
      ...running('cs_partners'),
      subagents: [sub('sa_partners_vanta', 'cs_partners', 'Summarise what Vanta asked for on the call', ago(4), 'Read `calls/vanta-2026-12-15.txt`', 3)],
    }),
    ...patch('cs_partners_h1', running('cs_partners_h1')),
    // Failed: the enrichment API refused its key part way through.
    ...patch('cs_enrich', {
      status: 'idle',
      activeTurnId: null,
      last: ago(51),
      lastTurn: {
        id: 'tn_enrich_7',
        status: 'failed',
        endedAt: iso(ago(51)),
        text: null,
        error: { code: 'tool_error', message: 'Clearbit refused the API key (401) at lead 213 of 400' },
        reason: null,
        forced: null,
      },
    }),
    ...patch('cs_invoicepdf', {
      last: ago(6),
      lastText: 'The renderer now writes one line per metered resource. Before I trust the totals I want to backfill November against the replica.',
    }),
    ...patch('cs_arm64', { last: day(1, 12, 3), text: 'Pinned the runner image; the pull request is up and green on 20 reruns.' }),
    ...patch('cs_firecracker', { text: 'Changelog read; two breaking changes to plan for.' }),
    ...patch('cs_dunning', { text: 'Three reminders at day 1, 4 and 9; copy approved by support.' }),
    ...patch('cs_taxid', { text: 'Field added; validation against VIES still to do.' }),
    ...patch('cs_teardown', { text: 'Pricing compared; the cold-start benchmarks are half run.' }),
    ...patch('cs_webinar', { text: 'Date agreed for 22 January; outline shared with their DevRel.' }),
    ...patch('cs_booth', { text: 'Booth, swag and travel are booked.' }),
    ...patch('cs_casestudy', { text: 'Waiting on a customer who went quiet in November.' }),
    ...patch('cs_launchpost', { text: 'Sent both quotes to legal; they answer by tomorrow morning.' }),
    ...patch('cs_offsite', { text: 'EUR 14,000 agreed with Tomás; venue contract due this week.' }),
    ...patch('cs_platform', { text: 'Ramp wants SSO before a pilot; I asked a helper for an estimate.' }),
  )

  // ---- helpers ----
  rows.push(
    // Platform.
    session({
      id: 'cs_coldstart_h1',
      title: 'Trace the overlay mount on resume',
      at: ago(26),
      work: 'wk_coldstart',
      parent: 'cs_coldstart',
      last: ago(0),
      ...running('cs_coldstart_h1'),
    }),
    // Stuck: running, and nothing from it for 38 minutes.
    session({
      id: 'cs_coldstart_h2',
      title: 'Bisect the restore regression',
      at: ago(64),
      work: 'wk_coldstart',
      parent: 'cs_coldstart',
      last: ago(38),
      status: 'running',
      activeTurnId: 'tn_coldstart_h2_1',
      lastText: 'Step 6 of 9: building 4f1c2e0 and running the restore benchmark.',
    }),
    session({
      id: 'cs_coldstart_h3',
      title: 'Read the Firecracker snapshot docs',
      at: day(1, 10, 20),
      work: 'wk_coldstart',
      parent: 'cs_coldstart',
      last: day(1, 10, 41),
      text: 'Restore maps guest memory lazily by default; `--mem-backend uffd` lets us prefault the hot pages ourselves.',
    }),
    session({
      id: 'cs_arm64_h1',
      title: 'Reproduce the arm64 flake 50 times',
      at: day(1, 11, 2),
      work: 'wk_arm64',
      parent: 'cs_arm64',
      last: day(1, 11, 48),
      text: 'Failed 7 of 50 runs, every time on the same `tmpfs` mount race in `e2e/fs.spec.ts`.',
    }),
    session({
      id: 'cs_firecracker_h1',
      title: 'Read the Firecracker 1.9 changelog',
      at: day(7, 9, 40),
      work: 'wk_firecracker',
      parent: 'cs_firecracker',
      last: day(7, 9, 58),
      text: 'Two breaking changes: the `vsock` config moved, and `mmds` v1 is gone.',
    }),
    session({
      id: 'cs_platform_h1',
      title: 'Estimate SSO for Ramp',
      at: day(2, 15, 2),
      parent: 'cs_platform',
      last: day(2, 15, 19),
      text: 'Three to four days with WorkOS; the unknown is SCIM, which Ramp has not asked for yet.',
    }),

    // Billing.
    session({
      id: 'cs_webhooks_h1',
      title: "Replay last week's Stripe events",
      at: ago(47),
      work: 'wk_webhooks',
      parent: 'cs_webhooks',
      last: ago(0),
      ...running('cs_webhooks_h1'),
    }),
    session({
      id: 'cs_webhooks_h2',
      title: 'Check the ledger for double-applied events',
      at: day(1, 9, 12),
      work: 'wk_webhooks',
      parent: 'cs_webhooks',
      last: day(1, 9, 44),
      text: 'Found 3 events applied twice in October, all from the outage on the 14th. None since the fix.',
    }),
    session({
      id: 'cs_invoicepdf_h1',
      title: 'Compare November totals with Stripe',
      at: ago(95),
      work: 'wk_invoicepdf',
      parent: 'cs_invoicepdf',
      last: ago(71),
      text: '1,412 of 1,418 invoices match to the cent. The six that do not all have a mid-month plan change.',
    }),
    session({
      id: 'cs_dunning_h1',
      title: 'Proofread the three reminder emails',
      at: day(2, 15, 30),
      work: 'wk_dunning',
      parent: 'cs_dunning',
      last: day(2, 15, 44),
      text: 'Fixed two typos and a wrong date in the day-9 email.',
    }),
    session({
      id: 'cs_billing_h1',
      title: 'Pull usage numbers for the March change',
      at: day(1, 10, 40),
      parent: 'cs_billing',
      last: day(1, 11, 2),
      text: 'At March prices, 82% of orgs pay less and 6% pay more than 20% more. The list of the 6% is in the note.',
    }),

    // GTM.
    session({
      id: 'cs_partners_h2',
      title: 'Draft the Linear follow-up',
      at: ago(140),
      work: 'wk_partners',
      parent: 'cs_partners',
      last: ago(118),
      text: 'Draft is in the tracker: the three things they asked for, and a slot on 8 January.',
    }),
    session({
      id: 'cs_gtm_h1',
      title: 'Summarise the Ramp call',
      at: ago(80),
      parent: 'cs_gtm',
      last: ago(73),
      text: 'Ramp is in. They want SSO before a pilot, a usage export, and a named contact for incidents.',
    }),
    // Stopped with the enrichment, when its key was refused.
    session({
      id: 'cs_enrich_h1',
      title: 'Enrich batch 3 of 4 (leads 201 to 300)',
      at: ago(66),
      work: 'wk_enrich',
      parent: 'cs_enrich',
      last: ago(51),
      closedAt: iso(ago(51)),
      lastText: 'Stopped at lead 213 when the session it works for failed.',
      lastTurn: { id: 'tn_enrich_h1_1', status: 'cancelled', endedAt: iso(ago(51)), text: null, error: null, reason: 'parent_failed', forced: true },
    }),
    session({
      id: 'cs_outbound_h1',
      title: 'Send the test batch to 60 leads',
      at: day(1, 16, 5),
      work: 'wk_outbound',
      parent: 'cs_outbound',
      last: day(1, 18, 50),
      text: '60 sent, 58 delivered, 7 replies so far: 11%.',
    }),
    session({
      id: 'cs_teardown_h1',
      title: 'Benchmark cold starts on E2B',
      at: day(3, 10, 15),
      work: 'wk_teardown',
      parent: 'cs_teardown',
      last: day(3, 10, 52),
      closedAt: iso(day(3, 10, 52)),
      lastText: 'Stopped by Maya at 140 of 500 runs.',
      lastTurn: { id: 'tn_teardown_h1_1', status: 'cancelled', endedAt: iso(day(3, 10, 52)), text: null, error: null, reason: 'interrupted', forced: false },
    }),
    session({
      id: 'cs_teardown_h2',
      title: 'Benchmark cold starts on Modal',
      at: day(3, 10, 15),
      work: 'wk_teardown',
      parent: 'cs_teardown',
      last: day(3, 11, 30),
      text: 'p50 410 ms, p95 1.9 s over 500 runs; the tail is image pulls.',
    }),
    session({
      id: 'cs_booth_h1',
      title: 'Price three swag vendors',
      at: day(6, 11),
      work: 'wk_booth',
      parent: 'cs_booth',
      last: day(6, 11, 25),
      text: 'Sticker Mule is cheapest and ships by the 3rd; the hoodies only from Printful.',
    }),

    // General.
    session({
      id: 'cs_hiring_h1',
      title: 'Try the take-home as a candidate',
      at: day(1, 13, 10),
      work: 'wk_hiring',
      parent: 'cs_hiring',
      last: day(1, 14, 2),
      text: 'Finished in 1 h 48 min. Step 3 asks for a deploy key nobody would have; I reworded it.',
    }),
  )
  return rows
}
