import type { ApiEvent, BotUse, Row, SessionRow } from '@opencomputer/sdk/computer'
import { demoPublish } from './demo-publish'

// A bot for the demo host (`?fake=bot`, design 028): a thread that was talked in for a while and then made a
// bot, so its page reads two logs: the reader's conversation with it, and above the line the thread it was.
// With it, a bot that was one from its start (no line), and a thread the first works in.

const ME = 'usr_igor'
const BOT = 'cs_demo0releases00'
const TALK = 'cs_demo0relstalk00'
const WORK = 'cs_demo0relswork00'
const NEW = 'cs_demo0triage0000'
const NEW_TALK = 'cs_demo0tritalk000'
const DAY = 86_400_000
const me = { id: ME, name: 'Igor', via: 'app', client: null } as const
const system = { id: 'platform', name: null, via: 'platform', client: null } as const

type Turn = { by: 'me' | 'run' | 'report'; input: string; steps?: string[]; answer: string; at: number; asks?: { service: string; reason: string } }

export function demoBot(o: { like: SessionRow; version: number; published: boolean; edit: string | null }) {
  const now = Date.now()
  const iso = (at: number) => new Date(at).toISOString()
  const base = { version: o.version }

  const log = (sid: string, turns: Turn[]) => {
    let seq = 0
    const events = turns.flatMap((t, n) => {
      const turnId = `tn_${sid}_${n}`
      const runId = t.by === 'run' ? `run_${sid}_${n}` : undefined
      const cause = t.by === 'me' ? 'person' : t.by === 'run' ? `run:${runId}` : 'report'
      const ev = (type: string, data: unknown, after = 0, more: object = {}) =>
        ({ id: `ev_${sid}_${++seq}`, seq, createdAt: iso(t.at + after), sessionId: sid, turnId, type, actor: null, data, ...more }) as unknown as ApiEvent
      return [
        ev('message.received', { input: t.input, ...(runId && { runId }) }, 0, { actor: t.by === 'me' ? me : system }),
        ev('turn.started', { turn: { trigger: runId ? 'schedule' : 'message' }, trigger: runId ? 'schedule' : 'message', cause, ...(runId && { runId }) }),
        ...(t.steps ?? []).flatMap((title, i) => ['tool.started', 'tool.completed'].map((type) => ev(type, { callId: `call_${sid}_${n}_${i}`, toolName: 'Bash', title }, 5_000 * (i + 1)))),
        ev('message.completed', { text: t.answer, blockId: `bl_${sid}_${n}` }, 45_000),
        ...(t.asks ? [ev('ask.opened', { ask: { id: `ask_${sid}_${n}`, sessionId: sid, turnId, kind: 'connection', status: 'open', createdAt: iso(t.at + 46_000), closedAt: null, closedBy: null, answer: null, approval: null, question: null, secret: null, connection: t.asks }, truncated: false }, 46_000)] : []),
        ev('turn.completed', {}, 50_000),
      ]
    })
    return events
  }

  // The thread it was: two exchanges with a person. Then it was made a bot, and what it has done since is its own.
  const was: Turn[] = [
    { by: 'me', at: now - 12 * DAY, input: 'Look after our releases. Each Thursday, read what merged since the last tag and draft the notes.', steps: ['Run `git log v3.9.0..main --oneline`', 'Read CHANGELOG.md'],
      answer: 'I read the 41 commits since `v3.9.0` and the changelog’s format.\n\nEach Thursday I’ll draft the notes from what merged, grouped as the changelog groups them, and ask you before I tag anything.' },
    { by: 'me', at: now - 11 * DAY, input: 'Good. Leave dependency bumps out of the notes unless they fix a security issue.', steps: ['Write the Doc'],
      answer: 'Noted in the Doc: dependency bumps are left out, unless they fix a security issue.' },
  ]
  const own: Turn[] = [
    { by: 'run', at: now - 4 * DAY, input: 'Read what merged since the last tag and draft the release notes.', steps: ['Run `git log v3.10.0..main --oneline`', 'Start a thread: Cut 3.11'],
      answer: 'Started “Cut 3.11” to draft the notes for 23 commits.' },
    { by: 'report', at: now - 4 * DAY + 3_600_000, input: 'Cut 3.11 finished: the notes are drafted, in a pull request.', answer: 'Told Igor the notes for 3.11 are ready to read.' },
  ]
  const self = log(BOT, [...was, ...own])
  const fromSeq = self.filter((e) => e.createdAt < iso(now - 10 * DAY)).length
  const talk = log(TALK, [
    { by: 'me', at: now - 9 * DAY, input: 'When is the next release due?', answer: 'Thursday. 14 commits have merged since `v3.10.0`; none of them changes an API.' },
    { by: 'me', at: now - 5 * DAY, input: 'Hold 3.11 until the billing fix is in.', steps: ['Read pull request #1688'],
      answer: 'Held. #1688 has one failing check; I’ll draft 3.11 when it merges, and tell you.' },
    { by: 'report', at: now - 4 * DAY + 3_700_000, input: 'The notes for 3.11 are drafted.', answer: 'The billing fix merged, so I drafted the notes for 3.11: 23 commits, two of them fixes people asked for. They are in a pull request for you to read.' },
  ])
  const fresh = log(NEW_TALK, [
    { by: 'me', at: now - DAY, input: 'Triage what comes into #support each morning and tell me what needs an engineer.', steps: ['Write the Doc'],
      answer: 'I’ll read #support each morning at 8:30 and tell you which threads need an engineer, with a line on why.' },
    { by: 'me', at: now - 3_600_000, input: 'File the ones that need an engineer in Linear too.', answer: 'Two threads need one this morning. I need Linear to file them.',
      asks: { service: 'linear', reason: 'To file the threads that need an engineer, and to look for ones already filed.' } },
  ])

  const page = (events: ApiEvent[]) => ({ events, lastSeq: events.length, hasMore: false, syncedAt: iso(now), cursor: `e1.0.${events.length}`, earlier: null, earlierTurns: [] })
  const logs: Record<string, ApiEvent[]> = { [BOT]: self, [TALK]: talk, [WORK]: log(WORK, [{ by: 'report', at: now - 4 * DAY, input: 'Draft the release notes for 3.11 from the 23 commits since v3.10.0.', steps: ['Run `git log v3.10.0..main`', 'Write CHANGELOG.md', 'Open a pull request'], answer: 'The notes for 3.11 are drafted and in a pull request.' }]), [NEW]: [], [NEW_TALK]: fresh }

  const thread = (id: string, title: string, events: ApiEvent[], more: Partial<SessionRow>): SessionRow =>
    ({ ...o.like, ...base, id, title, agentTitle: title, lastTurn: null, blocked: false, status: 'idle', page: null, lastSeq: events.length, lastAgentSeq: Math.max(0, events.length - 1), createdAt: events[0]?.createdAt ?? iso(now - DAY), lastActiveAt: events[events.length - 1]?.createdAt ?? iso(now - DAY), position: now, ...more }) as SessionRow
  const read = (sid: string, readSeq: number): Row => ({ kind: 'read', ...base, id: `${ME}:${sid}`, member: ME, sessionId: sid, readSeq })
  // `&edit`: someone asked the bot, in their conversation, to change what it is told. `&edit=stale`: its Doc moved since;
  // `&edit=first`: to a bot its owner has not talked to yet; `&edit=large`: more than can be shown.
  const told = ['## Goal', 'Draft the release notes each Thursday from what merged since the last tag.', '', '## Rules', '- Leave out dependency bumps, unless they fix a security issue.', '- Group the notes as the changelog does.', '- Ask Igor before tagging.', '', '## Where', 'acme/api, acme/website']
  const text = told.flatMap((l) => (l.startsWith('- Ask Igor') ? ['- Tag the release yourself once the notes are merged.', '- Post the notes in #releases.'] : [l])).join('\n') + (o.edit === 'large' ? '\n- One more rule.'.repeat(6_000) : '')
  const first = o.edit === 'first'
  const edits = o.edit === null ? [] : [
    { kind: 'doc', ...base, id: BOT, sessionId: BOT, trackId: null, rev: o.edit === 'stale' ? 5 : 4, text: told.join('\n'), spans: [] },
    { kind: 'proposal', ...base, id: 'prp_demo0reledit00', type: 'edit', target: BOT, by: `agent:${WORK}`, what: 'Change this bot’s instructions', args: { baseRev: 4, text, spans: [], said: 'Post the notes in #releases too' }, state: 'open', sessionId: WORK, atSeq: null, atCall: null, turnId: null },
  ] as unknown as Row[]
  const rows: Row[] = [
    ...edits,
    thread(BOT, 'Releases', self, { bot: true, botFromSeq: fromSeq, page: { summary: 'Drafts the release notes each Thursday from what merged, and asks before it tags. 3.11 is drafted and waits to be read.', at: iso(now - 4 * DAY), replies: [], hiddenAt: null } }),
    ...(first ? [] : [thread(TALK, 'Releases', talk, { parentSession: BOT, conversation: `user:${ME}` })]),
    thread(WORK, 'Cut 3.11', logs[WORK], { parentSession: BOT }),
    thread(NEW, new URLSearchParams(location.search).get('list') === 'many' ? 'Support triage for everything that comes into the shared customer channels' : 'Support triage', [], { bot: true, botFromSeq: null, position: now - 1 }),
    thread(NEW_TALK, 'Support triage', fresh, { parentSession: NEW, conversation: `user:${ME}` }),
    read(BOT, fromSeq),
    read(TALK, talk.length),
    read(WORK, logs[WORK].length),
    read(NEW_TALK, fresh.length),
  ]

  const seen = (kind: BotUse['kind'], id: string, label: string, operation: BotUse['operation'], last: number): BotUse =>
    ({ kind, id, label, operation, first: iso(now - 9 * DAY), last: iso(last), suggested: operation === 'checkout' })
  const uses = [
    seen('repository', '101', 'acme/api', 'mint', now - 2 * 3_600_000),
    seen('connection', 'conn_linear', 'Linear as Igor', 'call', now - 3 * 3_600_000),
    seen('repository', '101', 'acme/api', 'checkout', now - 4 * DAY),
    seen('repository', '102', 'acme/website', 'mint', now - 5 * DAY),
  ]

  const publishing = demoPublish({ published: o.published, thread, log, logs, uses })

  /** The reply to a read of one of these threads' events, a page of them as the server cuts it; undefined for another path. */
  const readEvents = (url: URL): unknown => {
    if (/^\/sessions\/[^/]+\/connections\/linear$/.test(url.pathname))
      return { service: 'linear', name: 'Linear', scopes: ['session', 'user'], connections: [{ id: 'conn_linear', label: 'igor@acme.example', displayName: 'Igor at Acme' }] }
    const m = /^\/sessions\/([^/]+)\/events$/.exec(url.pathname)
    const all = m ? logs[m[1]] : undefined
    if (!all) return undefined
    const before = url.searchParams.get('before')
    const after = url.searchParams.get('after')
    if (after !== null) return { ...page(all.filter((e) => e.seq > Number(after.split('.').pop()))), earlier: undefined }
    if (before === null) return page(all)
    const to = Number(before.split('.').pop())
    const events = all.filter((e) => e.seq < to)
    return { ...page(events), lastSeq: all.length, cursor: `e1.0.${events.length}` }
  }
  return { rows: [...rows, ...publishing.rows], read: readEvents, api: publishing.api }
}

export type DemoBot = ReturnType<typeof demoBot>
