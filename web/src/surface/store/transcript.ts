import type { ApiEvent, Ask, AttachmentRef, AttachmentShared, InboxEntry, MutationArgs, NeedRow, OpRow, Pending, PendingAttachment, Subagent } from '@opencomputer/sdk/computer'
import { OUT_OF_CREDITS, sayFailure } from './failure-text'

// Folds a session's events into what a conversation shows: people's messages,
// the agent's replies, its steps as single lines, its asks, and the subagents
// it launched with their own steps, and the files it sent. Types it does
// not know are skipped, as the API asks of every client.

// Where a message was written, when it was not here.
const VIA: Record<string, string> = { slack: 'Slack', opc: 'CLI', api: 'API' }

// A file of a person's message (work 126): what the event says of it, or, while
// the message is still being sent, how far its upload is.
export type ItemAttachment = AttachmentRef & { progress?: number; upload?: PendingAttachment['state']; error?: string }

export type Item =
  | {
      kind: 'user'
      key: string
      text: string
      author: string | null
      via?: string
      at: string
      state?: Delivery
      reason?: string
      fix?: Fix
      behind?: Behind
      attachments?: ItemAttachment[]
    }
  // `streaming`: still being written; its key is the one it keeps once whole.
  | { kind: 'agent'; key: string; text: string; at: string; streaming?: boolean }
  // A run of a turn's work between its messages: its steps and thinking, in
  // order, drawn as one line (see buildTranscript).
  | { kind: 'work'; key: string; entries: Entry[]; settled: boolean; ms: number | null; at: string }
  | { kind: 'ask'; key: string; ask: Ask; at: string }
  // A file the agent sent (design 022 5.1), drawn where it was sent; one from a
  // subagent names its run. Whether its bytes can be read is the store's row.
  | { kind: 'file'; key: string; file: AttachmentShared; run: string | null; at: string }
  // Subagents launched one after another, drawn as one group of rows (work
  // 148), where the first was launched. Its key is the first one's.
  | { kind: 'subagents'; key: string; subs: SubRow[]; at: string }
  // A message the person sent Elsewhere from here (work 182): it stays, and says where it went (store/routes.ts).
  | { kind: 'sent'; key: string; op: OpRow; at: string }
  // A line that is not a message: a structural change, "Stopped", a failure.
  | { kind: 'line'; key: string; text: string; tone: 'muted' | 'error'; at: string; undo?: string; undone?: boolean; fix?: Fix; open?: string }

// The way out a failure line offers (work 164): `credits`, out of credits (add
// credits, or connect the organization's own key); `keys`, the model refused
// the key the turn ran on (see the connected keys).
export type Fix = 'credits' | 'keys'

// Where the person's own message is on its way to the agent (work 134). No
// state: the agent has read it, and it is drawn where it did.
// `sending`: not yet accepted. `queued`: accepted, the machine not yet up.
// `waiting` (the server's `delivery: 'steered'`): with the running turn, read
// at its next step. `next` (`delivery: 'queued'`): read when the running turn ends. `failed`: refused, with the reason.
export type Delivery = 'sending' | 'queued' | 'waiting' | 'next' | 'failed'

// What a waiting message waits behind: the step running longest, and since when.
export type Behind = { title: string; since: string }

// A subagent: its latest state, and its steps so far. `activity`: what it is
// doing now, while it runs. `before`: what the parent thought before launching
// it, when that was all it did between this one and the one before.
export type SubRow = { key: string; sub: Subagent; steps: Step[]; activity: string | null; before: Entry[]; at: string }

// What the fold makes before work and subagents are grouped: each subagent on
// its own, and each of a turn's steps and thinking on its own (`entry`), or
// where the turn started (no `entry`). `key`: the line's, if it begins one.
type Lone = SubRow & { kind: 'subagent' }
type Run = { kind: 'run'; key: string; turnId: string; entry?: Entry; page?: true; at: string }
type Built = Item | Lone | Run

export type Step = { kind: 'step'; key: string; title: string; status: 'running' | 'done' | 'failed' }

// `text` of thinking is empty when the model hid it.
export type Entry = Step | { kind: 'thinking'; key: string; text: string; ms: number | null }

export type OpenBlock = { blockId: string; type: string; turnId: string; text: string }

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null)

/**
 * What `need.answer` wrote as the person's message before work 179 (`Answering "<what>":` and their words), to
 * those words, for each answered need of `needs`: the exact text it wrote from the need's stored answer, so
 * that only those messages lose the prefix.
 */
export function answeredWords(needs: Iterable<NeedRow>): Map<string, string> {
  const out = new Map<string, string>()
  for (const n of needs) {
    const a = n.answer
    if (n.state !== 'answered' || !a) continue
    const label = a.option !== undefined ? n.options?.[a.option]?.label : undefined
    const words = label && a.text ? `${label}\n\n${a.text}` : (label ?? a.text)
    if (words) out.set(`Answering "${n.what}":\n${words}`.trim(), words.trim())
  }
  return out
}

// `page_edit` and `page_read`, however the harness prefixes them.
const PAGE_TOOL = /(?:^|_|\.|\/)page_(?:edit|read)$/

const withoutSlackHeader = (text: string | null): string | null =>
  text && text.replace(/^\[Slack: from [^\n]*\]\n?/gm, '').trim()

// One rule for what a turn shows (work 133): every message the agent writes
// stays in view, in place, from its first streamed token; what it does between
// its messages (steps, thinking) is work, one line per run (see lines). A turn
// is laid out in order as it goes, so nothing it does later moves what is drawn.
//
// An item is created, keyed and placed by its first event; later events only
// update it (work 139). So the events may be the log's end, starting anywhere:
// what is built from them is the end of what the whole log builds, and the
// events before them, arriving later, add items above and move none.
//
// `me`: the person looking. `open`: the text still streaming, drawn as the
// message it will become, under the same key.
// `answered`: messages stored before work 179 as `Answering "<need>":` and the answer, each to the
// person's own words; built from the stored needs (answeredWords), so a message is never cut by its text alone.
export function buildTranscript(events: readonly ApiEvent[], me?: string, open?: OpenBlock | null, answered?: ReadonlyMap<string, string>): Item[] {
  const items: Built[] = []
  const steps = new Map<string, Step>()
  type Agent = Extract<Item, { kind: 'agent' }>
  // When each turn ended.
  const ended = new Map<string, string>()
  const asks = new Map<string, Extract<Item, { kind: 'ask' }>>()
  type Sub = Lone
  const subs = new Map<string, Sub>()
  // The person's messages the agent has not read yet (work 134): a steer
  // until `turn.steered` names its seq or its turn ends, a queued message
  // until its own turn starts. Each is drawn where it was read.
  type User = Extract<Item, { kind: 'user' }>
  const unread: { item: User; seq: number; turnId: string; queued: boolean }[] = []
  const read = (match: (u: (typeof unread)[number]) => boolean, at: string) => {
    for (let i = 0; i < unread.length; ) {
      if (!match(unread[i])) {
        i++
        continue
      }
      items.push({ ...unread[i].item, at })
      unread.splice(i, 1)
    }
  }
  // Steps running in each turn, by when they began, for what a steer waits behind.
  const running = new Map<string, { title: string; since: string; turnId: string }>()
  const addEntry = (e: ApiEvent, key: string, entry: Entry) => {
    items.push({ kind: 'run', key, turnId: e.turnId ?? '', entry, at: e.createdAt })
  }
  const settle = (turnId: string | null | undefined, at: string) => {
    if (!ended.has(turnId ?? '')) ended.set(turnId ?? '', at)
  }
  for (const e of events) {
    const d = (e.data ?? {}) as Record<string, unknown>
    switch (e.type) {
      case 'message.received': {
        // Input the platform writes is not drawn as a message (R15).
        if (e.actor?.via === 'platform' || e.actor?.id === 'platform') break
        const said = withoutSlackHeader(str(d.input)) ?? ''
        const text = answered?.get(said) ?? said
        // The event's own array is kept: an unchanged item compares equal by field.
        const attachments = Array.isArray(d.attachments) && d.attachments.length ? (d.attachments as ItemAttachment[]) : undefined
        // Journals before the computer stopped using the git author name carry " via Computer".
        const name = e.actor?.name?.replace(/ via Computer$/, '')
        if (!text && !attachments) break
        // What another agent passes to a thread is a marked line, not the person speaking (G4).
        if (e.actor?.via === 'agent') {
          if (text) items.push({ kind: 'line', key: messageKey(e), text, tone: 'muted', at: e.createdAt })
        } else {
          const item: User = {
            kind: 'user',
            key: messageKey(e),
            text,
            author: name && name !== e.actor?.id && e.actor?.id !== me ? name : null,
            via: e.actor?.via && VIA[e.actor.via],
            at: e.createdAt,
            ...(attachments && { attachments }),
          }
          const delivery = str(d.delivery)
          if ((delivery === 'steered' || delivery === 'queued') && e.turnId && !ended.has(e.turnId))
            unread.push({ item, seq: e.seq, turnId: e.turnId, queued: delivery === 'queued' })
          else items.push(item)
        }
        break
      }
      case 'message.completed': {
        if (d.parentCallId) break
        const text = str(d.text)
        if (!text) break
        const item: Agent = { kind: 'agent', key: str(d.blockId) ?? e.id, text, at: e.createdAt }
        items.push(item)
        break
      }
      case 'tool.started':
      case 'tool.completed':
      case 'tool.failed': {
        // Keeping the summary above the box is not a step of the work: the box shows it (work 189).
        if (PAGE_TOOL.test(str(d.toolName) ?? '') && !d.subagentId) {
          if (e.type === 'tool.started') items.push({ kind: 'run', key: `work-${str(d.callId) ?? e.id}`, turnId: e.turnId ?? '', page: true, at: e.createdAt })
          break
        }
        // A subagent's steps are its own; other nested calls are not shown.
        const sub = subs.get(str(d.subagentId) ?? '')
        if (!sub && (d.parentCallId || d.subagentId)) break
        const callId = str(d.callId) ?? e.id
        const status = e.type === 'tool.started' ? 'running' : e.type === 'tool.completed' ? 'done' : 'failed'
        if (!sub && status === 'running') running.set(callId, { title: str(d.title) ?? str(d.toolName) ?? 'Tool', since: e.createdAt, turnId: e.turnId ?? '' })
        else running.delete(callId)
        let step = steps.get(callId)
        if (step) step.status = status
        // A call that began before these events belongs to an item above them.
        else if (status !== 'running') break
        else {
          step = { kind: 'step', key: `step-${callId}`, title: str(d.title) ?? str(d.toolName) ?? 'Tool', status }
          steps.set(callId, step)
          if (sub) sub.steps.push(step)
          else addEntry(e, `work-${callId}`, step)
        }
        if (sub) {
          if (status === 'running') sub.activity = step.title
          sub.sub = { ...sub.sub, toolCalls: Math.max(sub.sub.toolCalls, sub.steps.length) }
        }
        break
      }
      case 'subagent.started':
      case 'subagent.ended': {
        const a = d.subagent as Subagent | undefined
        if (!a?.id) break
        const seen = subs.get(a.id)
        if (seen) {
          seen.sub = { ...a, toolCalls: Math.max(a.toolCalls ?? 0, seen.steps.length) }
          if (a.status !== 'running') {
            seen.activity = null
            for (const s of seen.steps) if (s.status === 'running') s.status = 'done'
          }
        } else if (e.type === 'subagent.started') {
          const item: Sub = { kind: 'subagent', key: `sa-${a.id}`, sub: a, steps: [], activity: a.activity ?? null, before: [], at: e.createdAt }
          subs.set(a.id, item)
          items.push(item)
        }
        break
      }
      case 'ask.opened':
      case 'ask.closed': {
        const ask = d.ask as Ask | undefined
        if (!ask) break
        const seen = asks.get(ask.id)
        if (seen) seen.ask = ask
        else if (e.type === 'ask.opened') {
          const item = { kind: 'ask' as const, key: `ask-${ask.id}`, ask, at: e.createdAt }
          asks.set(ask.id, item)
          items.push(item)
        }
        break
      }
      case 'attachment.shared': {
        const file = d as unknown as AttachmentShared
        if (!file.attachment?.id) break
        const run = file.subagentId ? (subs.get(file.subagentId)?.sub.name ?? 'a subagent') : null
        items.push({ kind: 'file', key: `fl-${file.attachment.id}`, file, run, at: e.createdAt })
        break
      }
      case 'reasoning.completed': {
        if (d.parentCallId) break
        addEntry(e, `work-${e.id}`, { kind: 'thinking', key: e.id, text: str(d.text) ?? '', ms: typeof d.durationMs === 'number' ? d.durationMs : null })
        break
      }
      case 'session.compacted':
        items.push({ kind: 'line', key: e.id, text: 'Context compacted', tone: 'muted', at: e.createdAt })
        break
      // Written by a track's agent before tracks went (design 026): old journals still hold them.
      case 'track.note': {
        const text = str(d.text)
        if (text) items.push({ kind: 'line', key: e.id, text, tone: 'muted', at: e.createdAt })
        break
      }
      case 'turn.failed': {
        settle(e.turnId, e.createdAt)
        const err = d.error as { message?: unknown } | undefined
        const message = str(err?.message)
        // The harness's own word for a key the provider refused (work 164).
        if (message && /authentication_failed|invalid api key|invalid x-api-key/i.test(message))
          items.push({ kind: 'line', key: e.id, text: 'The model provider refused the key this turn ran on.', tone: 'error', at: e.createdAt, fix: 'keys' })
        else items.push({ kind: 'line', key: e.id, text: message ?? 'The turn failed.', tone: 'error', at: e.createdAt })
        // Steers its turn did not take start the next one.
        read((u) => !u.queued && u.turnId === e.turnId, e.createdAt)
        break
      }
      case 'turn.cancelled':
        settle(e.turnId, e.createdAt)
        // A queued message whose turn is withdrawn before it starts comes
        // first; steers the stopped turn did not take start the next one.
        read((u) => u.queued && u.turnId === e.turnId, e.createdAt)
        items.push({ kind: 'line', key: e.id, text: 'Stopped', tone: 'muted', at: e.createdAt })
        read((u) => u.turnId === e.turnId, e.createdAt)
        break
      case 'turn.completed':
        settle(e.turnId, e.createdAt)
        read((u) => !u.queued && u.turnId === e.turnId, e.createdAt)
        break
      case 'turn.steered': {
        const seq = d.messageSeq
        read((u) => u.seq === seq, e.createdAt)
        break
      }
      case 'turn.started': {
        const id = e.turnId ?? ''
        read((u) => u.queued && u.turnId === id, e.createdAt)
        // The turn's work line is drawn from its start, so what comes later does not move it.
        if (!ended.has(id)) items.push({ kind: 'run', key: `work-${id}`, turnId: id, at: e.createdAt })
        break
      }
    }
  }
  // The text streaming: the message it will be, under the key it will have.
  if (open?.text && !ended.has(open.turnId) && !items.some((i) => i.key === open.blockId)) {
    const last = events[events.length - 1]
    items.push({ kind: 'agent', key: open.blockId, text: open.text, at: last?.createdAt ?? new Date(0).toISOString(), streaming: true })
  }
  const out = lines(items, ended)
  // Not read yet: last, with where each waits.
  for (const u of unread) {
    let behind: Behind | undefined
    if (!u.queued)
      for (const r of running.values()) if (r.turnId === u.turnId && (!behind || r.since < behind.since)) behind = { title: r.title, since: r.since }
    out.push({ ...u.item, state: u.queued ? 'next' : 'waiting', ...(behind ? { behind } : {}) })
  }
  return grouped(out, new Set([...subs.values()].map((s) => `step-${s.sub.callId}`)))
}

// A turn's steps and thinking with nothing else between them are one work
// line. It is settled once anything follows it or its turn ends, having worked
// until then, from the turn's start or its first entry. A line reserved at the
// turn's start that nothing came to goes once the turn moves on.
function lines(items: Built[], ended: ReadonlyMap<string, string>): (Item | Lone)[] {
  const out: (Item | Lone)[] = []
  for (let i = 0; i < items.length; ) {
    const first = items[i]
    if (first.kind !== 'run') {
      out.push(first)
      i++
      continue
    }
    const run: Run[] = []
    for (let it = items[i]; it?.kind === 'run' && it.turnId === first.turnId; it = items[++i]) run.push(it)
    const end = ended.get(first.turnId)
    const until = [items[i]?.at, end].filter((t) => t !== undefined).sort()[0]
    const entries = run.flatMap((r) => (r.entry ? [r.entry] : []))
    if (!entries.length && until !== undefined) continue
    // After its answer the agent may think, write the summary and end: the answer stays the last thing said.
    const opens = run.some((r) => !r.entry && !r.page)
    if (end !== undefined && !opens && run.some((r) => r.page) && entries.every((en) => en.kind === 'thinking')) continue
    out.push({
      kind: 'work',
      key: first.key,
      entries: end === undefined ? entries : entries.map((en) => (en.kind === 'step' && en.status === 'running' ? { ...en, status: 'done' } : en)),
      settled: until !== undefined,
      ms: until === undefined ? null : Date.parse(until) - Date.parse(first.at),
      at: first.at,
    })
  }
  return out
}

// Subagents launched one after another are one group (work 148). A launch is
// its row, so it is not also a step of the parent's line. The parent's work
// between two of them, when it only thought and launched the next, is not a
// line of its own: the thinking goes with the next row. Anything else the
// parent did between (another step, a message, an ask) ends the group, and
// keeps its line.
function grouped(items: (Item | Lone)[], launches: Set<string>): Item[] {
  const out: Item[] = []
  const row = (r: Lone): SubRow => ({ key: r.key, sub: r.sub, steps: r.steps, activity: r.activity, before: r.before, at: r.at })
  const onlyLaunch = (w: Item | Lone | undefined): w is Extract<Item, { kind: 'work' }> =>
    w?.kind === 'work' && w.entries.every((en) => en.kind === 'thinking' || (en.kind === 'step' && launches.has(en.key)))
  for (let i = 0; i < items.length; i++) {
    const it = items[i]
    if (it.kind === 'work') {
      const entries = it.entries.filter((en) => !launches.has(en.key))
      // A line that only launched: the rows say it.
      if (entries.length < it.entries.length) {
        if (entries.length) out.push({ ...it, entries })
        continue
      }
    }
    if (it.kind !== 'subagent') {
      out.push(it)
      continue
    }
    const subs = [row(it)]
    for (;;) {
      const next = items[i + 1]
      if (next?.kind === 'subagent') {
        subs.push(row(next))
        i++
      } else if (onlyLaunch(next) && items[i + 2]?.kind === 'subagent') {
        const after = items[i + 2] as Lone
        subs.push({ ...row(after), before: next.entries.filter((en) => en.kind === 'thinking') })
        i += 2
      } else break
    }
    out.push({ kind: 'subagents', key: subs[0].key, subs, at: subs[0].at })
  }
  return out
}

// The id the sender gave a message. A steer joins the running turn, so its
// turnId is that turn's and its own id is messageId: two messages in one turn
// must not share a key.
const messageKey = (e: ApiEvent): string => {
  const id = (e.data as { messageId?: unknown } | undefined)?.messageId
  return typeof id === 'string' ? id : (e.turnId ?? e.id)
}

/** The key the message of event `e` is drawn under; null for an event that is not a message. */
export function messageKeyOf(e: ApiEvent): string | null {
  if (e.type === 'message.received') return messageKey(e)
  if (e.type === 'message.completed') return str((e.data as Record<string, unknown> | undefined)?.blockId) ?? e.id
  return null
}

// The person's own messages that no event shows yet: queued here, waiting in
// the session's inbox, or refused by the host (spec 40.2, steps 6 and 7).
// `attachments`: the client's pending files, for how far a message's uploads are.
export function unsent(
  events: readonly ApiEvent[],
  pending: readonly Pending[],
  inbox: readonly InboxEntry[],
  sid: string,
  attachments: readonly PendingAttachment[] = [],
): Item[] {
  const seen = new Set<string>()
  for (const e of events) if (e.type === 'message.received') seen.add(messageKey(e))
  const out: Item[] = []
  const mine = new Set<string>()
  const files = (ids: string[] | undefined): Pick<Item & { kind: 'user' }, 'attachments'> => {
    if (!ids?.length) return {}
    const held = new Map(attachments.map((a) => [a.id, a]))
    return {
      attachments: ids.map((id) => {
        const a = held.get(id)
        return a
          ? { id, name: a.name, mimetype: a.mimetype, bytes: a.bytes, progress: a.progress, upload: a.state, error: a.error?.reason }
          : { id, name: 'file', mimetype: '', bytes: 0 }
      }),
    }
  }
  for (const p of pending) {
    if (p.kind === 'session' && p.sessionId === sid) {
      // Created without a message (files go first): nothing of the person's to show.
      if (!p.body.turnId || p.body.input === undefined) continue
      mine.add(p.body.turnId)
      if (!seen.has(p.body.turnId))
        out.push({ kind: 'user', key: p.body.turnId, text: p.body.input, author: null, at: new Date(p.at).toISOString(), state: 'sending', ...files(p.body.attachments) })
    } else if (p.kind === 'turn' && p.sessionId === sid) {
      mine.add(p.turnId)
      if (!seen.has(p.turnId))
        out.push({ kind: 'user', key: p.turnId, text: p.input, author: null, at: new Date(p.at).toISOString(), state: 'sending', ...files(p.attachments) })
    }
  }
  for (const i of inbox) {
    if (i.kind !== 'turn' || mine.has(i.id) || !i.text) continue
    if (i.by.startsWith('agent:') || i.by === 'platform') continue
    const reason = i.error ? sayFailure({ code: i.error, reason: i.message ?? '' }) : undefined
    const fix: Fix | undefined = i.error && OUT_OF_CREDITS.has(i.error) ? 'credits' : undefined
    // Already drawn as received (a Slack message is, before admission): say
    // under it that the agent never took it on, or nothing would (work 164).
    if (seen.has(i.id)) {
      if (i.error)
        out.push({ kind: 'line', key: `${i.id}:refused`, text: `Not taken on · ${reason}`, tone: 'error', at: i.at, fix })
      continue
    }
    out.push({ kind: 'user', key: i.id, text: i.text, author: null, at: i.at, state: i.error ? 'failed' : 'queued', reason, fix })
  }
  return out
}

export function formatDuration(ms: number): string {
  const s = Math.max(1, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return s % 60 ? `${m}m ${s % 60}s` : `${m}m`
  const h = Math.floor(m / 60)
  return m % 60 ? `${h}h ${m % 60}m` : `${h}h`
}

// "Hid 5 things from this page", "Showed 1 thing on this page", or both.
function pageLine(args: OpRow['args']): string | null {
  const items = (args as Partial<MutationArgs['page.set']>).items ?? []
  const things = (n: number) => `${n} thing${n === 1 ? '' : 's'}`
  const hid = items.filter((i) => i.visible === false).length
  const showed = items.filter((i) => i.visible === true).length
  if (hid && showed) return `Hid ${things(hid)} from this page and showed ${showed}`
  return hid ? `Hid ${things(hid)} from this page` : showed ? `Showed ${things(showed)} on this page` : null
}

// One line per structural change an agent made, with its Undo (A18, R15):
// "Moved under X · Undo", "Renamed from X · Undo".
export function opLines(
  ops: Iterable<OpRow>,
  where: { sessionId: string },
  names: { thread(id: string): string; me?: string },
): Item[] {
  const out: Item[] = []
  for (const op of ops) {
    // The person's actor changed several threads at once (work 182): said in each, and undone together.
    if (op.name === 'work.edit') {
      const { items } = op.args as { items: { thread: string; under?: string | null; title?: string; earlier?: boolean; done?: boolean }[] }
      const said = items.flatMap((i) => {
        if (i.thread !== where.sessionId) return []
        if (i.under !== undefined) return [i.under ? `Moved under **${names.thread(i.under)}**` : 'Moved out to the top']
        if (i.earlier !== undefined) return [i.earlier ? 'Put in Earlier' : 'Brought back from Earlier']
        if (i.done === false) return ['Opened again']
        return i.title ? [`Renamed to **${i.title}**`] : []
      })
      const others = new Set(items.map((i) => i.thread)).size - 1
      if (said.length)
        out.push({
          kind: 'line',
          key: op.id,
          text: `${said.join(' · ')}${others ? ` · with ${others} other thread${others === 1 ? '' : 's'}` : ''}`,
          tone: 'muted',
          at: new Date(op.at).toISOString(),
          undo: op.undoneBy ? undefined : op.id,
          undone: !!op.undoneBy,
        })
      continue
    }
    if (op.sessionId !== where.sessionId) continue
    // A person's merge of a pull request, and its revert (work 118): GitHub's, so said whoever did it.
    if (op.name === 'result.merge' || op.name === 'result.revert') {
      const m = op.args as { number?: number; base?: string; method?: string | null; branchDeleted?: boolean }
      const who = op.by === names.me ? 'You' : op.by.startsWith('agent:') ? 'The agent' : 'A teammate'
      const how = m.method === 'squash' ? ' · squashed' : m.method === 'rebase' ? ' · rebased' : ''
      const merged = op.name === 'result.merge'
      out.push({
        kind: 'line',
        key: op.id,
        text: merged
          ? `${who} merged #${m.number} into **${m.base}**${how}${m.branchDeleted ? ' · branch deleted' : ''}`
          : `${who} reverted it with #${m.number}`,
        tone: 'muted',
        at: new Date(op.at).toISOString(),
        undo: merged && !op.undoneBy ? op.id : undefined,
        undone: merged && !!op.undoneBy,
      })
      continue
    }
    if (!op.by.startsWith('agent:') || op.name === 'undo') continue
    const a = op.args as Record<string, string | null | undefined>
    const before = (op.inverse as { args?: Record<string, string> } | null)?.args
    let text: string | null = null
    if (op.name === 'thread.place' && 'parent' in a) text = a.parent ? `Moved under **${names.thread(a.parent)}**` : 'Moved out to the top'
    else if (op.name === 'thread.rename' && before?.title) text = `Renamed from **${before.title}**`
    else if (op.name === 'page.set') text = pageLine(op.args)
    if (!text) continue
    out.push({
      kind: 'line',
      key: op.id,
      text,
      tone: 'muted',
      at: new Date(op.at).toISOString(),
      undo: op.undoneBy ? undefined : op.id,
      undone: !!op.undoneBy,
    })
  }
  return out
}

// The item a place in a thread falls in (design 026 5.1): the one holding the call `call` (an ask, or a
// step of a turn's work), else the one drawn where event `at` happened. Null while its events are not here.
export function anchorKey(items: readonly Item[], events: readonly ApiEvent[], at: number | null, call: string | null): string | null {
  const holding = (id: string) => {
    for (const i of items) {
      if (i.key === `ask-${id}`) return i.key
      if (i.kind === 'work' && i.entries.some((e) => e.key === `step-${id}`)) return i.key
      if (i.kind === 'subagents' && i.subs.some((s) => s.sub.callId === id)) return i.key
    }
    return null
  }
  if (call) {
    const k = holding(call)
    if (k) return k
  }
  const e =
    at !== null
      ? (events.find((x) => x.seq === at) ?? events.find((x) => x.seq > at))
      : call
        ? events.find((x) => str((x.data as Record<string, unknown> | undefined)?.callId) === call)
        : undefined
  if (!e) return null
  // A message is itself, wherever it is drawn: one the agent read later is not where it was sent.
  const said = messageKeyOf(e)
  if (said && e.seq === at && items.some((i) => i.key === said)) return said
  const c = str((e.data as Record<string, unknown> | undefined)?.callId)
  const k = c ? holding(c) : null
  if (k) return k
  let best: string | null = null
  for (const i of items) if (i.at <= e.createdAt) best = i.key
  return best ?? items[0]?.key ?? null
}
