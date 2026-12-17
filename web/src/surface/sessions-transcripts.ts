import type { Ask, ApiEvent, SessionRow, Subagent } from '@opencomputer/sdk/computer'
import { ME } from './areas-fixture'

// What each demo session said and did, as the events a real session's log
// holds (the shapes `store/transcript.ts` reads), for the transcript beside
// the in-depth view's table. Five sessions have a full log written by hand:
// steps folded into work, sub-agents, a harness approval, a steer, a failure.
// Every other session gets a short log made from its row: what it was asked,
// a few steps, and its last reply. Times are set against `now`.

type Data = Record<string, unknown>

const SEC = 1000
const MIN = 60 * SEC

// A session's log, written forward in time.
export class Log {
  readonly events: ApiEvent[] = []
  private turn: string | null = null
  private turns = 0
  private calls = 0
  constructor(
    readonly sid: string,
    public t: number,
  ) {}

  private push(type: string, data: Data, o: { turn?: string | null; actor?: ApiEvent['actor'] } = {}) {
    const seq = this.events.length + 1
    this.events.push({
      id: `ev_${this.sid}_${seq}`,
      seq,
      createdAt: new Date(this.t).toISOString(),
      sessionId: this.sid,
      turnId: o.turn !== undefined ? o.turn : this.turn,
      type,
      actor: o.actor ?? null,
      data,
    })
    return this
  }

  at(t: number) {
    this.t = Math.max(this.t, t)
    return this
  }
  wait(seconds: number) {
    this.t += seconds * SEC
    return this
  }
  // A line from the person, and the turn it starts. `steer`: said while a turn runs.
  user(input: string, o: { via?: string; steer?: boolean; name?: string } = {}) {
    const actor = { id: ME, name: o.name ?? null, via: o.via ?? 'app', client: null }
    if (o.steer && this.turn) {
      this.push('message.received', { input, ifBusy: 'steer', delivery: 'steered' }, { actor })
      return this.push('turn.steered', { messageSeq: this.events.length })
    }
    this.turn = `tn_${this.sid.slice(3)}_${++this.turns}`
    this.push('message.received', { input, ifBusy: 'queue', delivery: 'queued' }, { actor })
    this.push('session.status_changed', { from: 'idle', to: 'running' }, { turn: null })
    return this.wait(1).push('turn.started', { turn: { trigger: 'message' } })
  }
  // A line the area's session passed on to this one: drawn muted.
  handed(input: string) {
    this.turn = `tn_${this.sid.slice(3)}_${++this.turns}`
    this.push('message.received', { input, ifBusy: 'queue', delivery: 'queued' }, { actor: { id: 'agent', name: null, via: 'agent', client: null } })
    this.push('session.status_changed', { from: 'idle', to: 'running' }, { turn: null })
    return this.wait(1).push('turn.started', { turn: { trigger: 'message' } })
  }
  think(text: string, seconds = 3) {
    this.wait(seconds)
    return this.push('reasoning.completed', { text, durationMs: seconds * SEC })
  }
  say(text: string) {
    this.wait(2)
    return this.push('message.completed', { text, blockId: `blk_${this.sid}_${this.events.length}`, parentCallId: null })
  }
  // One step: started, and after `seconds` completed (or failed, or left running).
  tool(title: string, seconds = 4, o: { name?: string; end?: 'completed' | 'failed' | 'running'; sub?: string } = {}) {
    const callId = `call_${this.sid.slice(3)}_${++this.calls}`
    const data = { callId, toolName: o.name ?? 'Bash', title, parentCallId: null, ...(o.sub ? { subagentId: o.sub } : {}) }
    this.wait(1).push('tool.started', data)
    if (o.end === 'running') return this
    this.wait(seconds)
    return this.push(o.end === 'failed' ? 'tool.failed' : 'tool.completed', data)
  }
  tools(titles: readonly string[], seconds = 4) {
    for (const t of titles) this.tool(t, seconds)
    return this
  }
  // A sub-agent: launched by a Task step, its steps its own, and its answer.
  // Without `result` it is still running at the end of the log.
  agent(id: string, name: string, steps: readonly string[], result: string | null, seconds = 6) {
    const callId = `call_${id}`
    const started = this.t
    const sub = (status: Subagent['status'], activity: string | null): Subagent => ({
      id,
      sessionId: this.sid,
      turnId: this.turn ?? '',
      callId,
      name,
      agentType: 'general-purpose',
      background: false,
      status,
      activity,
      toolCalls: steps.length,
      tokens: steps.length * 2900,
      createdAt: new Date(started).toISOString(),
      endedAt: status === 'running' ? null : new Date(this.t).toISOString(),
      durationMs: status === 'running' ? null : this.t - started,
      result: status === 'running' ? null : result,
      resultTruncated: false,
      error: null,
      stoppedBy: null,
    })
    this.push('tool.started', { callId, toolName: 'Task', title: name, parentCallId: null })
    this.push('subagent.started', { subagent: sub('running', null) })
    steps.forEach((s, i) => this.tool(s, seconds, { sub: id, end: !result && i === steps.length - 1 ? 'running' : 'completed' }))
    if (!result) return this
    this.wait(2).push('subagent.ended', { subagent: sub('completed', null) })
    return this.push('tool.completed', { callId, toolName: 'Task', title: name, parentCallId: null })
  }
  ask(ask: Ask) {
    this.wait(1)
    return this.push('ask.opened', { ask })
  }
  end(o: { failed?: string; stopped?: boolean } = {}) {
    this.wait(1)
    if (o.failed) this.push('turn.failed', { error: { code: 'tool_error', message: o.failed } })
    else if (o.stopped) this.push('turn.cancelled', { reason: 'interrupted', forced: false, input: null })
    else this.push('turn.completed', {})
    this.push('session.status_changed', { from: 'running', to: 'idle' }, { turn: null })
    this.turn = null
    return this
  }
  get running() {
    return this.turn
  }
}

// ---- the five written by hand ----

function coldstart(now: number): Log {
  const day1 = new Date(now)
  day1.setDate(day1.getDate() - 1)
  day1.setHours(10, 4, 0, 0)
  const l = new Log('cs_coldstart', day1.getTime())
  l.handed('Find the 180 ms we lose between snapshot restore and the first exec. Platform wants cold start under 300 ms at p95.')
    .think('Start from the numbers: where does a restore spend its time today? Then read the restore path before guessing.', 4)
    .say('Starting with a baseline so every change after this has something to beat.')
    .tools(['Read `vmm/src/snapshot/restore.rs`', 'Read `vmm/src/snapshot/mod.rs`', 'Run `cargo build --release -p vmm`', 'Run `./restore-bench --iters 200 --json > base.json`'], 5)
    .tool('Run `jq \'.p50, .p95\' base.json`', 2)
    .say(
      'Baseline over 200 restores of the 512 MB guest:\n\n| | p50 | p95 |\n|---|---|---|\n| restore to first exec | 214 ms | 391 ms |\n| of which: memory map | 12 ms | 18 ms |\n| of which: first exec | 188 ms | 342 ms |\n\nThe time is not in restore itself; it is in the first exec after it. That points at page faults on first touch.',
    )
    .end()
  l.at(day1.getTime() + 25 * MIN)
    .user('makes sense. can you check whether the overlay mount is part of it too? Lars thinks it is')
    .think('Two questions: page faults, and the overlay mount. They are independent, so a helper can take the overlay while I take the faults.', 2)
    .say("Worth checking both. I've started a helper on the overlay mount so it does not hold up the page-fault work.")
    .tool('Start helper: Trace the overlay mount on resume', 2, { name: 'Helper' })
    .end()
  l.at(now - 14 * MIN)
    .handed('Keep going on the page faults; the overlay helper is still tracing.')
    .think('Count faults per phase. If most land in the first 40 ms, prefaulting the hot set with userfaultfd is the obvious lever.', 5)
    .tools(['Run `perf stat -e page-faults,major-faults ./restore-bench --iters 50`', 'Run `perf record -g -- ./restore-bench --iters 50`', 'Run `perf report --stdio --sort sym | head -40`'], 6)
    .say('31,000 faults in the first 40 ms after resume, nearly all minor faults on guest memory. That matches the gap.')
    .agent(
      'sa_coldstart_faults',
      'Profile page faults during restore',
      ['Run `perf stat -e page-faults ./restore-bench`', 'Read `vmm/src/memory/uffd.rs`', 'Run `perf trace -F all --no-syscalls ./restore-bench --iters 5`'],
      null,
      8,
    )
  return l
}

function webhooks(now: number): Log {
  const d = (days: number, h: number, m = 0) => {
    const x = new Date(now)
    x.setDate(x.getDate() - days)
    x.setHours(h, m, 0, 0)
    return x.getTime()
  }
  const l = new Log('cs_webhooks', d(3, 15, 12))
  l.handed('No Stripe invoice event should be lost when our endpoint is down. Make the retries safe.')
    .think('Two failure modes: events Stripe gives up on, and events applied twice when a retry races the original. Read the handler first.', 4)
    .tools(['Read `billing/webhooks/handler.ts`', 'Read `billing/webhooks/retry.ts`', 'Grep `event.id` in `billing/`', 'Query `\\d stripe_events`'], 4)
    .say(
      'Found the gap. The handler writes to the ledger before it records the event id, so a retry that lands mid-write applies the event twice. And the retry queue backs off to six hours, which uses most of the three days Stripe keeps an event.\n\nPlan:\n1. Record the event id first, in the same transaction, with a unique key.\n2. Back off 1 min, 5 min, 30 min, then hourly.\n3. Soak it for four hours against replayed traffic.',
    )
    .end()
  l.at(d(1, 9, 10))
    .user('go ahead. keep the hourly retries going for the whole 3 days')
    .tools(['Edit `billing/webhooks/handler.ts`', 'Edit `billing/webhooks/retry.ts`', 'Create `db/migrations/0193_stripe_event_unique.sql`', 'Run `npm test -- billing/webhooks`'], 5)
    .tool('Run `npm run db:migrate -- --dry-run`', 3)
    .tool('Start helper: Check the ledger for double-applied events', 2, { name: 'Helper' })
    .say('Retries are idempotent now: the event id is written first under a unique key, and a duplicate is a no-op. Tests pass. A helper is checking the ledger for events already applied twice.')
    .tool('Open pull request #419: Idempotent webhook retries', 3, { name: 'GitHub' })
    .end()
  l.at(now - 2 * 60 * MIN - 5 * MIN)
    .user('start the soak test on staging')
    .think('Four hours of replayed traffic, with the endpoint taken down for 10 minutes every hour to force retries.', 3)
    .tools(['Run `./scripts/deploy.sh staging billing`', 'Start helper: Replay last week\'s Stripe events', 'Run `./scripts/chaos.sh --target billing-webhooks --down 10m --every 1h`'], 5)
    .say('Soak test is running on staging: last week\'s events replayed, and the endpoint goes down for 10 minutes every hour.')
    .wait(50 * 60)
    .tools(['Query `select count(*) from stripe_events where processed_at is null`', 'Query `select event_id, count(*) from ledger group by 1 having count(*) > 1`'], 3)
    .say('First hour: 9,120 events, the outage at 0:50 retried cleanly. Nothing lost, nothing applied twice.')
    .wait(58 * 60)
    .tools(['Query `select count(*) from stripe_events where processed_at is null`', 'Read `soak/2026-12-17.log` (last 400 lines)'], 3)
    .say('Soak test at 2 of 4 hours: 18,240 events, none lost, none applied twice.')
  return l
}

function invoicepdf(now: number): Log {
  const d = (days: number, h: number, m = 0) => {
    const x = new Date(now)
    x.setDate(x.getDate() - days)
    x.setHours(h, m, 0, 0)
    return x.getTime()
  }
  const l = new Log('cs_invoicepdf', d(4, 10))
  l.handed('Invoices should show one line per metered resource, with the unit price. Today they show a single "Usage" line.')
    .think('Find the renderer and where usage is summed. The data is per resource already; it is collapsed somewhere before rendering.', 3)
    .tools(['Read `billing/invoices/render.tsx`', 'Read `billing/invoices/lines.ts`', 'Grep `sumUsage` in `billing/`'], 4)
    .say('`lines.ts` sums every metered resource into one "Usage" line before the renderer sees it. The per-resource lines and their unit prices are already on the Stripe invoice; I will render those instead.')
    .end()
  l.at(d(1, 15, 30))
    .user('show compute in vCPU-hours and memory in GB-hours, same as the pricing page')
    .tools(['Edit `billing/invoices/lines.ts`', 'Edit `billing/invoices/render.tsx`', 'Run `npm test -- billing/invoices`', 'Run `npm run invoices:preview -- --org org_7Hq2 --month 2026-11`'], 5)
    .say('Done: compute in vCPU-hours, memory in GB-hours, storage in GB-months, each with its unit price. The preview for one November invoice matches Stripe to the cent.')
    .end()
  l.at(now - 96 * MIN)
    .user('before we ship, check the totals against every November invoice')
    .think('Compare all November invoices rendered the new way with Stripe\'s totals. A helper can do the comparison while I prepare the backfill.', 3)
    .tool('Start helper: Compare November totals with Stripe', 2, { name: 'Helper' })
    .wait(22 * 60)
    .say('1,412 of 1,418 invoices match to the cent. The six that do not all have a mid-month plan change, which the new lines prorate per day and the old line did not.')
    .tools(['Read `billing/invoices/prorate.ts`', 'Edit `billing/invoices/prorate.ts`', 'Run `npm test -- billing/invoices/prorate`'], 5)
    .say('The renderer now writes one line per metered resource. Before I trust the totals I want to backfill November against the replica.')
    .ask({
      id: 'hask_invoicepdf_1',
      sessionId: 'cs_invoicepdf',
      turnId: l.running ?? '',
      kind: 'approval',
      status: 'open',
      createdAt: new Date(now - 6 * MIN).toISOString(),
      closedAt: null,
      closedBy: null,
      answer: null,
      approval: { toolName: 'Bash', title: 'Run the November backfill against the billing replica', command: 'npm run backfill -- --month 2026-11 --replica', input: { command: 'npm run backfill -- --month 2026-11 --replica' } },
      question: null,
      secret: null,
    })
  return l
}

function partners(now: number): Log {
  const d = (days: number, h: number, m = 0) => {
    const x = new Date(now)
    x.setDate(x.getDate() - days)
    x.setHours(h, m, 0, 0)
    return x.getTime()
  }
  const l = new Log('cs_partners', d(12, 10))
  l.handed('Get ten design partners on a call before January. Start with the twenty accounts on the shortlist.')
    .tools(['Read `partners/shortlist.csv`', 'Search the CRM for the 20 shortlisted accounts', 'Draft 20 invites from the partner template'], 4)
    .say('Twenty invites drafted, each naming the one thing that account asked us for. Sent from Maya, as the outbound test showed people answer a person.')
    .end()
  l.at(d(3, 9, 15))
    .handed('Ramp said yes on the call; they want SSO before a pilot.')
    .tools(['Update `partners/tracker.csv`', 'Read the Ramp call notes'], 3)
    .say('Three of ten are in: Ramp, Linear and Vanta. Ramp is waiting on an SSO estimate from Platform, due Tuesday.')
    .end()
  l.at(now - 75 * MIN)
    .user('use the new deck for the Retool call', { via: 'slack', name: 'Maya Okafor' })
    .say('Will do. The Retool invite now carries the December deck.')
    .tool('Attach `decks/2026-12-partner-program.pdf` to the Retool invite', 2)
    .end()
  l.at(now - 22 * MIN)
    .handed('Keep chasing: Retool and Replit still need a slot this week.')
    .think('Retool has a thread already; Replit has no named contact. A helper can find the right person at Replit while I book Retool.', 2)
    .tool('Start helper: Find the right contact at Replit', 2, { name: 'Helper' })
    .tools(['Search the CRM for "Retool"', 'Read the thread with Retool (6 emails)'], 5)
    .say('Retool\'s platform lead, Dana, answered in November and asked to talk after their freeze, which ended Monday. Proposing Thursday 15:00 or Friday 10:00.')
    .agent('sa_partners_vanta', 'Summarise what Vanta asked for on the call', ['Read `calls/vanta-2026-12-15.txt`'], null, 10)
  return l
}

function enrich(now: number): Log {
  const d = (days: number, h: number, m = 0) => {
    const x = new Date(now)
    x.setDate(x.getDate() - days)
    x.setHours(h, m, 0, 0)
    return x.getTime()
  }
  const l = new Log('cs_enrich', d(2, 9, 30))
  l.handed('Add titles and company size to the 400 conference leads in `leads/kubecon.csv`.')
    .tools(['Read `leads/kubecon.csv`', 'Run `node scripts/enrich.mjs --dry-run --limit 5`'], 4)
    .say('The dry run works on five leads. Enriching all 400 in batches of 100, one helper per batch.')
    .end()
  l.at(d(1, 16, 5))
    .user('skip anyone at a company under 20 people')
    .say('Skipping them: 38 leads so far.')
    .end()
  l.at(now - 67 * MIN)
    .handed('Carry on with batches 3 and 4.')
    .tool('Start helper: Enrich batch 3 of 4 (leads 201 to 300)', 2, { name: 'Helper' })
    .wait(9 * 60)
    .tool('Run `node scripts/enrich.mjs --from 201 --to 300`', 6 * 60, { end: 'failed' })
    .tool('Run `curl -s -o /dev/null -w "%{http_code}" https://person.clearbit.com/v2/people/find?email=test@example.com`', 2, { end: 'failed' })
    .think('401 on a plain request: the key itself is refused, not rate limited. Retrying will not help; someone has to rotate the key.', 2)
    .end({ failed: 'Clearbit refused the API key (401) at lead 213 of 400' })
  return l
}

// The stuck helper: a bisect whose sixth build has gone quiet.
function bisect(now: number): Log {
  const l = new Log('cs_coldstart_h2', now - 64 * MIN)
  l.handed('Restore got 40 ms slower at p95 somewhere between `v0.31.0` and `main`. Bisect it with `./restore-bench --iters 50` and report the first bad commit.')
    .think('About 300 commits in range, so nine steps. Each step: build, then 50 restores. Call a commit bad if p95 is over 360 ms.', 3)
    .tools(['Run `git bisect start main v0.31.0`', 'Run `cargo build --release -p vmm`'], 3)
    .tool('Run `./restore-bench --iters 50 --json | jq .p95`', 95)
    .say('Step 1 of 9, `a91d3c4`: p95 352 ms, good.')
  const steps: [string, string, boolean][] = [
    ['e07b5a1', '388', false],
    ['c3f9020', '349', true],
    ['7d2e8b6', '391', false],
    ['5b0c1af', '355', true],
  ]
  steps.forEach(([sha, p95, good], i) => {
    l.tool(`Run \`git bisect ${i === 0 ? 'good' : steps[i - 1][2] ? 'good' : 'bad'}\``, 1)
      .tool('Run `cargo build --release -p vmm`', 150)
      .tool('Run `./restore-bench --iters 50 --json | jq .p95`', 95)
      .say(`Step ${i + 2} of 9, \`${sha}\`: p95 ${p95} ms, ${good ? 'good' : 'bad'}.`)
  })
  l.tool('Run `git bisect good`', 1)
    .tool('Run `cargo build --release -p vmm && ./restore-bench --iters 50 --json`', 0, { end: 'running' })
  return l
}

const HAND: Record<string, (now: number) => Log> = {
  cs_coldstart: coldstart,
  cs_coldstart_h2: bisect,
  cs_webhooks: webhooks,
  cs_invoicepdf: invoicepdf,
  cs_partners: partners,
  cs_enrich: enrich,
}

// The sessions whose log is written by hand.
export const WRITTEN = Object.keys(HAND)

// A short log for any other session, from its row.
function fromRow(s: SessionRow, now: number): Log {
  const start = Date.parse(s.createdAt) || now - 60 * MIN
  const last = Date.parse(s.lastActiveAt) || start
  const l = new Log(s.id, start)
  const task = s.lastExchange?.input ?? s.title ?? 'Carry on.'
  if (s.part === 'helper') l.handed(task)
  else l.user(task)
  const words = (s.title ?? '').toLowerCase()
  const steps = /benchmark|bench|profil|trace|reproduce/.test(words)
    ? ['Read the setup notes', 'Run the benchmark (warm-up)', 'Run the benchmark', 'Summarise the runs']
    : /read|changelog|docs/.test(words)
      ? ['Fetch the page', 'Read it end to end', 'Note what affects us']
      : /email|draft|proofread|summar|follow-up/.test(words)
        ? ['Read the notes', 'Draft', 'Check names, dates and numbers']
        : ['Read what is there', 'Make the change', 'Check it']
  const span = Math.max(30, Math.min((last - start) / SEC - 10, 20 * 60))
  l.think('Read what is there before changing anything.', 2)
  l.tools(steps, span / (steps.length + 1))
  const running = s.status === 'running' || s.status === 'starting'
  if (running) {
    l.tool(s.lastText ?? 'Working', 0, { end: 'running' })
    return l
  }
  if (s.lastTurn?.status === 'cancelled' || s.closedAt) {
    if (s.lastText) l.say(s.lastText)
    return l.end({ stopped: true })
  }
  l.at(last - 2 * SEC)
  if (s.lastText) l.say(s.lastText)
  return l.end()
}

export function transcriptOf(s: SessionRow, now: number): Log {
  return (HAND[s.id] ?? ((n: number) => fromRow(s, n)))(now)
}
