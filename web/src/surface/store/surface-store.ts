import { createStore, type StoreApi } from 'zustand/vanilla'
import {
  ATTACHMENTS_PER_MESSAGE,
  makeId,
  Refused,
  type Answer,
  type Failure,
  type FeedFrame,
  type MutationArgs,
  type MutationName,
  type Pending,
  type PendingAttachment,
  type ResultRow,
  type Row,
  type ScheduleRow,
  type SessionRow,
  type SettingsPatch,
  THREAD_DEPTH_MAX,
  derive,
} from '@opencomputer/sdk/computer'
import type { To } from '../ui/ToPicker'
import type { RouteView } from './routes'
import type { Location, Pane } from '../host'
import { atHome, NOWHERE } from '../host'
import { trackLinkCopied } from '@/lib/funnel-analytics'
import { readAbove } from './above'
import { botCalls } from './bot-calls'
import { blockedIn, botsSpoke, runNotes } from './blocked'
import { watchConversations } from './conversations'
import { hotPathMeter, appTurnFact } from './hot-path'
import { saveMerged } from './doc-save'
import { OUT_OF_CREDITS, sayFailure, sayMergeFailure, whatFailed } from './failure-text'
import { over } from './schedule-words'
import { appOpenFact, navigationStart, openMeter } from './open-meter'
import { preparer, typingMeter, type ComputerAhead } from './prepare'
import { mergeable, pullNumber, revertOf, underWay } from './pulls'
import { hurriedClient } from './hurried-client'
import { overlay } from './overlay'
import { pageWake } from './page-wake'
import { serverReads } from './server-reads'
import { isCompacting } from './transcript'
import { readRow, applyFrame, Draft, emptyRows, type Rows } from './rows'
import { KEPT, NO_COUNTS, type Counts, type Kept, type Landing, type State, type SurfaceOptions, type Theme, type Toast, type ListMode, SIDE_WIDTH } from './surface-state'
import { chatOf, talkOf, homeView, ixOf, listView, pageOf, openTops, pinsOf, PINNED, placesView, threadView, underView, type ListView, type ThreadView } from './views'

// The surface's one store (spec 26.2): what the server last said, the
// person's unconfirmed writes replayed on top, and what is open on screen.
// Components read it through selectors and never await.

function without<T>(r: Record<string, T>, key: string): Record<string, T> {
  const next = { ...r }
  delete next[key]
  return next
}

// A thread, or a place in it, as a link names it.
type Place = Partial<Pick<Location, 'thread' | 'at' | 'call' | 'q' | 'settings'>>
const escaped = (t: string) => t.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`)

export type Surface = ReturnType<typeof createSurface>

const samePlace = (a: Location, b: Location) => (Object.keys(NOWHERE) as (keyof Location)[]).every((k) => k === 'pane' || a[k] === b[k])

export function createSurface(o: SurfaceOptions) {
  const { host } = o
  const me = host.principal.subject
  const { client, hurry } = hurriedClient(host, o.storage)

  let kept: Partial<Kept> = {}
  try {
    const all = JSON.parse(o.kept?.get() ?? '{}') as Record<string, unknown>
    // Only what is kept now: what a release with tracks kept (layouts, track tabs) is dropped.
    kept = Object.fromEntries(KEPT.filter((k) => k in all).map((k) => [k, all[k]]))
    // A place kept before threads had anchors has none.
    if (kept.loc) kept.loc = { ...NOWHERE, ...kept.loc, at: null, call: null, q: null }
  } catch {
    // A cache that does not parse is dropped.
  }
  const here = host.location.get()
  const somewhere = here.thread || here.track || here.start || here.scheduled || here.bots

  const store: StoreApi<State> = createStore<State>(() => ({
    me,
    ready: false,
    synced: false,
    status: 'connecting',
    base: emptyRows(),
    rows: emptyRows(),
    pending: [],
    attachments: [],
    canAttach: true,
    counts: NO_COUNTS,
    bots: {},
    asks: {},
    convos: {},
    toasts: [],
    unmerged: {},
    palette: false,
    routesSeen: [],
    keysSheet: false,
    earlierNext: undefined,
    doneNext: undefined,
    missing: {},
    unopened: {},
    arrive: here.thread && (here.at !== null || here.call) ? { sid: here.thread, at: here.at, call: here.call, q: here.q, n: 1 } : null,
    find: null,
    scope: null,
    startBot: false,
    stale: false,
    device: null,
    doc: null,
    own: null,
    above: {},
    schedule: null,
    listHidden: false,
    sideHidden: false,
    sideWidth: SIDE_WIDTH,
    openThings: {},
    finishedOpen: {},
    earlierOpen: false,
    doneOpen: false,
    summaryFolded: {},
    drafts: {},
    readByAgent: {},
    draftAttachments: {},
    startSession: null,
    startSettings: {},
    startPersonal: false,
    listMode: 'mine',
    theme: 'system',
    reviewMode: 'summary',
    previewsHidden: false,
    ...kept,
    loc: somewhere ? here : (kept.loc ?? NOWHERE),
  }))
  const get = store.getState
  const set = store.setState

  // ---- rows ----

  // Rows read by query (Earlier's pages, search): beneath the feed's.
  let under: Rows = emptyRows()
  const answered = new Map<string, Extract<Pending, { kind: 'answer' | 'dismiss' }>>()
  const compose = (base: Rows, pending: Pending[]): Rows => {
    const d = new Draft(base)
    for (const kind of ['session', 'schedule', 'result', 'need', 'note', 'arrangement', 'proposal'] as const)
      for (const row of under[kind].values()) {
        const have = d.get(kind, row.id)
        if (!have || have.version < row.version) d.set(row)
      }
    // An answer leaves `pending` on its 2xx reply, which can come before the
    // feed's row: until that row says the ask is closed the answer stays on
    // top, so the dot does not come back and is not announced again.
    for (const p of pending) if (p.kind === 'answer' || p.kind === 'dismiss') answered.set(p.key, p)
    const held: Pending[] = []
    for (const [key, p] of answered) {
      if (pending.some((x) => x.key === key)) continue
      if (base.session.get(p.sessionId)?.asks.some((x) => x.id === p.askId && x.status === 'open')) held.push(p)
      else answered.delete(key)
    }
    return overlay(d.done(), held.length ? [...pending, ...held] : pending, me)
  }
  const recompose = (change: Partial<State> = {}) => {
    const s = { ...get(), ...change }
    set({ ...change, rows: compose(s.base, s.pending) })
    after()
  }
  // The server counts the threads under Earlier; the top-level ones read by query
  // are then held as rows too, so the count shown leaves those out.
  let served = NO_COUNTS
  const counted = (base: Rows): Counts => {
    const c: Counts = { ...served }
    for (const t of under.session.values()) {
      if (!t.earlierAt || t.parentSession || base.session.has(t.id)) continue
      const fold = t.doneAt ? 'done' : 'earlier'
      c[fold] = Math.max(0, c[fold] - 1)
    }
    return c
  }
  const addUnder = (rows: Row[]) => {
    const d = new Draft(under)
    for (const row of rows) d.set(row)
    under = d.done()
    recompose({ counts: counted(get().base) })
    for (const sid of watching.keys()) begin(sid)
  }
  // The server holds this session: in the feed, or read by query.
  const onServer = (sid: string) => get().base.session.has(sid) || under.session.has(sid)

  const stops: (() => void)[] = []
  const onFrame = (frame: FeedFrame) => {
    const s = get()
    // The pending copies this frame confirms have already left `pending()`
    // (the SDK drops them in the same step), so one set shows neither twice.
    const base = applyFrame(s.base, frame)
    // The list's Earlier is of top-level threads: the ones under a parent are counted apart.
    if (frame.counts) {
      let under = 0
      for (const n of Object.values(frame.counts.parentEarlier ?? {})) under += n
      // A Done thread is counted under Done, as the list shows it there.
      const done = frame.counts.doneEarlier ?? 0
      served = { earlier: Math.max(0, frame.counts.earlier - under - done), done }
    }
    set({
      base,
      pending: client.pending().get(),
      counts: frame.counts ? counted(base) : s.counts,
    })
    for (const sid of watching.keys()) begin(sid)
    recompose()
    if (s.synced || frame.more || frame.held) return
    // Set once the rows are in: what this first answer brings is not announced as new.
    set({ synced: true })
    after()
    void readAhead()
  }
  // The feed has arrived: the threads with a mark, then the latest, are the
  // ones most likely opened next, so their conversations are read ahead, one
  // after another (work 139, 7.4).
  const AHEAD = 10
  const readAhead = async () => {
    const l = list()
    const shown = openTops(l).flatMap((t) => [t, ...underView(get().rows, me, t.id).open])
    const next = shown.sort(
      (a, b) => Number(!!b.mark) - Number(!!a.mark) || (a.session.lastActiveAt < b.session.lastActiveAt ? 1 : a.session.lastActiveAt > b.session.lastActiveAt ? -1 : 0),
    )
    for (const t of next.slice(0, AHEAD)) await ahead(t.id)
  }

  // ---- what follows a change: reading, notifying, staying somewhere real ----

  let blockedBefore: Set<string> | null = null
  let toldBefore: Set<string> | null = null
  const list = (): ListView => {
    const s = get()
    return listView(s.rows, me, s.counts)
  }
  const focused = o.focused ?? (() => typeof document === 'undefined' || document.hasFocus())
  const visible = o.visible ?? (() => typeof document === 'undefined' || document.visibilityState === 'visible')

  function after() {
    const s = get()
    if (!s.ready) return
    const sid = s.loc.thread
    // The caller's own conversation with a bot is read on the bot's page (design 028 8.3): a link to it opens
    // there, at the message it names. The place it names is the conversation's, so it leaves the address,
    // where it would read as a place in the bot's own log.
    const page = sid ? pageOf(s.rows, me, sid) : sid
    if (sid && page !== sid) {
      const loc = { ...s.loc, thread: page, at: null, call: null, q: null }
      set({ loc, own: null })
      host.location.set(loc, { replace: true })
      return after()
    }
    // Opening a thread reads it (R7): the bold and the ring clear. A bot's page reads the caller's conversation
    // with it, made the first time they open it (design 028 4.1); the bot's own read mark is left as it was.
    const open = visible() && !s.loc.result ? sid : null
    const reading = open ? chatIn(s, open) : null
    if (sid && s.synced && derive.isBot(ixOf(s.rows), sid)) {
      // What the bot's box still holds once the conversation is there (it arrived by the feed after a failed
      // open, or the page was reloaded while a first message waited) goes on in the conversation's box.
      const chat = chatIn(s, sid)
      if (!chat) void conversationWith(sid).then((c) => c && carryDraft(sid, c))
      else if (chat !== sid) carryDraft(sid, chat)
    }
    if (reading) {
      const row = s.rows.session.get(reading)
      const read = readRow((id) => s.rows.read.get(id), me, reading)?.readSeq ?? 0
      if (row && row.lastSeq > Math.max(read, unmarked.get(reading) ?? 0) && onServer(reading)) mutate('read.set', { sid: reading, seq: row.lastSeq })
    }
    if (sid && s.rows.session.has(sid)) shown.add(sid)
    // The thread that was open is gone (deleted, here or elsewhere): home. One a link named and the
    // feed does not hold is read by itself; one the server does not have is shown as not found.
    if (sid && s.synced && !s.rows.session.has(sid)) {
      if (shown.has(sid)) go(NOWHERE, { replace: true })
      else lookUp(sid)
    } else if (!sid && s.loc.track && s.ready) {
      // An old `/k/<trk>` link (design 026 5.10): the thread the track became, by its `wasTrack`.
      let was: string | null = null
      for (const t of s.rows.session.values()) if (t.wasTrack === s.loc.track) was = t.id
      if (was) go({ ...NOWHERE, thread: was }, { replace: true })
      else if (s.synced) go(NOWHERE, { replace: true })
    }
    // Only a new row of Needs you is announced outside the app (R27); the badge counts them all.
    const now = blockedIn(s.rows, me)
    if (blockedBefore && s.synced)
      for (const [key, b] of now)
        if (!blockedBefore.has(key))
          host.notify({
            threadId: b.threadId,
            askId: b.askId,
            title: b.title,
            body: b.body,
            choices: b.approval
              ? [
                  { id: 'allow', label: 'Allow' },
                  { id: 'deny', label: 'Deny' },
                ]
              : undefined,
          })
    if (!blockedBefore || blockedBefore.size !== now.size) host.badge(now.size)
    blockedBefore = new Set(now.keys())
    // What a run reported, and what a bot said unasked, is announced the same way, and is not counted:
    // nothing waits (design 027 4.4, 028 4.4).
    // Not what is said in the thread the person has open in the window they are in: they are reading it.
    // On another screen or behind another app, it is open and nobody sees it.
    const told = new Map([...botsSpoke(s.rows, me), ...runNotes(s.rows, me)])
    if (toldBefore && s.synced) for (const [id, n] of told) if (!toldBefore.has(id) && !(n.threadId === open && focused())) host.notify(n)
    toldBefore = new Set(told.keys())
  }

  // The read marks the server refused, each thread's last. Sent again only once the thread has
  // something new: the refusal takes the mark back, so the thread is unread again at once.
  const unmarked = new Map<string, number>()
  // Threads that were on screen, and threads read by themselves (once each).
  const shown = new Set<string>()
  const looked = new Set<string>()
  function lookUp(sid: string) {
    if (looked.has(sid)) return
    looked.add(sid)
    client.read<{ rows: Row[] }>(`/work/threads/${encodeURIComponent(sid)}`).then(
      (reply) => {
        if (get().unopened[sid]) set({ unopened: without(get().unopened, sid) })
        addUnder(reply.rows)
      },
      (e: unknown) => {
        if (e instanceof Refused && e.code === 'session_not_found') return set({ missing: { ...get().missing, [sid]: true } })
        // Offline or failing: said, and read again when it is next named.
        looked.delete(sid)
        if (!get().unopened[sid]) set({ unopened: { ...get().unopened, [sid]: true } })
      },
    )
  }

  // The caller's conversation with a bot: found in the rows, else asked for, which makes it when there is none.
  // Null when the bot refuses them one; a call that did not get through is made again when next wanted.
  let makingBot = false
  // Bots made here, before their rows arrive: without its row one would pass for a thread and be written to itself.
  const made = new Set<string>()
  const chatIn = (s: State, sid: string) => {
    const chat = chatOf(s.rows, me, sid)
    return chat === sid && made.has(sid) && !s.rows.session.has(sid) ? null : chat
  }
  const meeting = new Map<string, Promise<string | null>>()
  // Why the caller has no conversation with a bot, as the server said it, and the bot's row then: asked again when
  // the row has changed (a bot opened again), or when they next send.
  const refusedBy = new Map<string, { why: Refused; row: SessionRow | undefined }>()
  const noConversation = (bot: string) => {
    const why = refusedBy.get(bot)?.why
    return `Not sent: ${why ? sayFailure(why) : 'the bot could not be reached'}`
  }
  // A composer's files, uploaded for another session, go up again for this one from the bytes this page holds.
  // `kept`: the ones that did not, which stay where they were.
  function uploadedFor(sid: string, ids: string[]) {
    const again: string[] = []
    const kept: string[] = []
    for (const id of ids) {
      const blob = blobs.get(id)
      if (!blob) {
        kept.push(id)
        continue
      }
      try {
        const next = client.attach(sid, blob)
        blobs.set(next.id, blob)
        again.push(next.id)
        void client.removeAttachment(id)
      } catch (e) {
        kept.push(id)
        const name = (blob as File).name || 'A file'
        toast({
          text: `${name} was not sent: ${e instanceof Refused ? sayFailure(e) : 'something went wrong'}`,
          tone: 'error',
        })
      }
    }
    return { again, kept }
  }
  const joined = (...texts: (string | undefined)[]) =>
    texts.filter((t) => t?.trim()).join('\n\n')
  // What was being written on the bot's page before its conversation was there, words and files, goes on in the
  // conversation's box. A file that could not go (its bytes are gone, or the server refused it) stays, and is
  // not tried again.
  const uncarried = new Set<string>()
  function carryDraft(bot: string, chat: string) {
    const from = `t:${bot}`
    const to = `t:${chat}`
    const typed = get().drafts[from]
    if (typed) {
      actions.setDraft(to, joined(get().drafts[to], typed))
      actions.setDraft(from, '')
    }
    const all = get().draftAttachments[from] ?? []
    const files = all.filter((id) => !uncarried.has(id))
    if (files.length) {
      const { again, kept } = uploadedFor(chat, files)
      for (const id of kept) uncarried.add(id)
      setDraftAttachments(to, [...(get().draftAttachments[to] ?? []), ...again])
      setDraftAttachments(from, all.filter((id) => uncarried.has(id)))
    }
  }
  // `again`: asked of the server even when it refused before.
  function conversationWith(
    bot: string,
    again = false,
  ): Promise<string | null> {
    // By the rows' own word, not `chatOf`: a bot just made has no row yet, and would pass for a thread.
    const have = derive.conversationOf(ixOf(get().rows), bot, me)?.id
    if (have) return Promise.resolve(have)
    let p = meeting.get(bot)
    if (p) return p
    const refused = refusedBy.get(bot)
    if (refused && !again && refused.row === get().rows.session.get(bot))
      return Promise.resolve(null)
    refusedBy.delete(bot)
    p = (async () => {
      try {
        const c = await client.bots.conversations.open(bot, 'me')
        looked.add(c.sessionId)
        addUnder((await client.read<{ rows: Row[] }>(`/work/threads/${encodeURIComponent(c.sessionId)}`)).rows)
        return c.sessionId
      } catch (e) {
        if (e instanceof Refused)
          refusedBy.set(bot, { why: e, row: get().rows.session.get(bot) })
        return null
      } finally {
        meeting.delete(bot)
      }
    })()
    meeting.set(bot, p)
    return p
  }
  // The caller's first message to a bot waits for their conversation with it to be made. One at a time for a bot:
  // the box it was written in is emptied when the message is taken, so a second Enter has nothing to send twice,
  // and what it held is back in `back`'s box when the conversation cannot be had. While it waits, its words and
  // files are a kept draft of their own (`first:<bot>`), so a page reloaded meanwhile still has them: `unheld`
  // puts them back in the bot's box.
  const first = new Set<string>()
  function unheld() {
    for (const held of new Set([...Object.keys(get().drafts), ...Object.keys(get().draftAttachments)])) {
      if (!held.startsWith('first:')) continue
      const back = `t:${held.slice('first:'.length)}`
      actions.setDraft(back, joined(get().drafts[held], get().drafts[back]))
      actions.setDraft(held, '')
      setDraftAttachments(back, [...(get().draftAttachments[held] ?? []), ...(get().draftAttachments[back] ?? [])])
      setDraftAttachments(held, [])
    }
  }
  async function sendFirst(
    bot: string,
    input: string,
    opt: { now?: boolean; draftKey?: string; back: string },
  ) {
    if (first.has(bot)) return
    first.add(bot)
    const held = `first:${bot}`
    actions.setDraft(held, input)
    if (opt.draftKey) {
      setDraftAttachments(held, get().draftAttachments[opt.draftKey] ?? [])
      setDraftAttachments(opt.draftKey, [])
      actions.setDraft(opt.draftKey, '')
    }
    const chat = await conversationWith(bot, true)
    first.delete(bot)
    if (chat) {
      // The held files were uploaded for another session: the send takes them to the conversation.
      actions.send(chat, input, { now: opt.now, draftKey: held })
      setDraftAttachments(held, [])
      return
    }
    actions.setDraft(held, '')
    actions.setDraft(opt.back, joined(input, get().drafts[opt.back]))
    setDraftAttachments(opt.back, [
      ...(get().draftAttachments[held] ?? []),
      ...(get().draftAttachments[opt.back] ?? []),
    ])
    setDraftAttachments(held, [])
    toast({ text: noConversation(bot), tone: 'error' })
    // The conversation may be there all the same (the feed brought it, and reading it back failed): what went back
    // in the bot's box is carried on to the one shown.
    after()
  }

  // ---- where the person is ----

  // Arriving at a place in a thread (a row of home, a link with `?at=`): the page scrolls there and
  // marks it, once per arrival. Leaving for a place without one forgets it, so that the thread opened
  // again from the list is at its end.
  const arriving = (loc: Location, to?: Landing): Partial<State> =>
    loc.thread && (loc.at !== null || loc.call || to)
      ? { arrive: { ...to, sid: loc.thread, at: loc.at, call: loc.call, q: loc.q, n: (get().arrive?.n ?? 0) + 1 } }
      : get().arrive
        ? { arrive: null }
        : {}
  const isHome = (loc: Location) => atHome(loc) && !loc.track
  // That home's box starts a bot is chosen for what is written in it: with nothing there it is a thread again.
  const stillBot = () => get().startBot && !!get().drafts.new?.trim()
  // Home, its box focused. `bot`: it is chosen to start one.
  function openStart(bot = false) {
    set(bot ? { startBot: true, scope: null } : { startBot: stillBot() })
    go({ ...NOWHERE, start: true })
  }
  function go(loc: Location, opt?: { replace?: boolean; started?: boolean; to?: Landing }) {
    const s = get()
    // Picked in the list over it, the place is there already.
    if (s.loc.pane === 'threads' && samePlace(loc, { ...s.loc, at: null, call: null, q: null })) return closePane()
    // What was found takes the place of the search in history.
    if (s.loc.pane === 'search') opt = { ...opt, replace: true }
    const change: Partial<State> = { loc, ...arriving(loc, opt?.to) }
    if (s.find && s.find.sid !== loc.thread) change.find = null
    // A device shown in the side column belongs to the page it was opened on.
    if (s.device && s.device.page !== loc.thread) change.device = null
    if (s.doc && s.doc !== loc.thread) change.doc = null
    if (s.own && s.own !== loc.thread) change.own = null
    if (s.schedule && s.schedule.page !== loc.thread) change.schedule = null
    if (!isHome(loc)) change.startBot = stillBot()
    opens.at(loc.thread, { started: opt?.started })
    set(change)
    host.location.set(loc, opt)
    after()
    reloadIfStale()
  }
  stops.push(
    host.location.onChange((loc) => {
      // Only a pane over the place: the person has not gone anywhere.
      if (loc.pane !== get().loc.pane && samePlace(loc, get().loc)) return set({ loc })
      opens.at(loc.thread)
      set({ loc, ...arriving(loc), ...(!isHome(loc) && { startBot: stillBot() }) })
      after()
    }),
  )
  host.onOpen((t) => {
    if (t.new) openStart()
    else if (t.threadId) go({ ...NOWHERE, thread: t.threadId })
    else if (t.trackId) go({ ...NOWHERE, track: t.trackId })
  })
  host.onAnswer?.((a) => {
    client.answer(a.threadId, a.askId, { decision: a.choice === 'allow' ? 'allow' : 'deny' })
    sync()
  })

  // ---- writes ----

  const sync = () => recompose({ pending: client.pending().get() })
  const toast = (t: Omit<Toast, 'id'>) => {
    const id = makeId('op')
    set({ toasts: [...get().toasts.slice(-2), { ...t, id }] })
    setTimeout(() => dismissToast(id), t.ms ?? (t.undo ? 8000 : 5000))
  }
  const dismissToast = (id: string) => set({ toasts: get().toasts.filter((t) => t.id !== id) })

  function mutate<N extends MutationName>(name: N, args: MutationArgs[N]) {
    const r = client.mutate(name, args)
    r.settled.catch(() => {})
    sync()
    return r
  }
  // Takes back all a write did (a Done's cascade too): one `undo` of the operation the server
  // wrote for it, once its reply has named it. A write that was refused wrote nothing to take back.
  const undoOf = (sent: { op: Promise<string | null> }) =>
    void sent.op.then(
      (opId) => {
        if (opId) mutate('undo', { opId })
      },
      () => {},
    )
  const settle = (r: { settled: Promise<void> }) => {
    r.settled.catch(() => {})
    sync()
  }

  // The box a need's answer was typed in, where that was not its thread's.
  const answeredIn = new Map<string, string>()

  const onFailure = (f: Failure) => {
    answered.delete(f.entry.key)
    const e = f.entry
    const mark = e.kind === 'mutation' && e.name === 'read.set' ? (e.args as { sid: string; seq: number }) : null
    if (mark) unmarked.set(mark.sid, mark.seq)
    sync()
    if (mark) return
    // saveDoc merges and saves again.
    if (e.kind === 'mutation' && e.name === 'doc.save' && f.code === 'conflict') return
    const what = whatFailed(e)
    if (e.kind === 'mutation' && (e.name === 'result.merge' || e.name === 'result.revert')) {
      const why = sayMergeFailure(f)
      const id = (e.args as { resultId: string }).resultId
      if (e.name === 'result.merge') set({ unmerged: { ...get().unmerged, [id]: { why, head: get().base.result.get(id)?.pull?.head ?? null } } })
      return toast({ text: `${what}: ${why}`, tone: 'error' })
    }
    if (e.kind === 'mutation' && e.name === 'say') {
      const { text, from } = e.args as MutationArgs['say']
      const key = from ? draftKeyOf(from.sid) : 'new'
      if (!get().drafts[key]) actions.setDraft(key, text)
    }
    // A message the host refused is held in the session's inbox and stands by the box as the
    // thread's next step, with Send again and Edit: putting it back in the box as well would leave
    // two copies to drift apart, and a toast would say it a third time. Its files, which the inbox
    // does not carry, are kept here for Send again.
    const held = (f.detail as { id?: unknown } | undefined)?.id === (e.kind === 'turn' ? e.turnId : null)
    if (e.kind === 'turn' && (held || get().rows.session.get(e.sessionId)?.inbox.some((i) => i.id === e.turnId && i.error))) {
      if (e.attachments?.length) refusedFiles.set(e.turnId, e.attachments)
      return
    }
    // What the person typed is not lost: it goes back in its box, unless
    // something new was typed there meanwhile.
    if (e.kind === 'mutation' && e.name === 'need.answer') {
      const { needId, text } = e.args as MutationArgs['need.answer']
      const sid = get().rows.need.get(needId)?.sessionId
      const key = answeredIn.get(needId) ?? (sid && draftKeyOf(sid))
      if (text && key && !get().drafts[key]) actions.setDraft(key, text)
    }
    if (e.kind === 'turn' || e.kind === 'session') {
      const input = e.kind === 'turn' ? e.input : e.body.input
      const key = e.kind === 'session' ? 'new' : draftKeyOf(e.sessionId)
      if (input && !get().drafts[key]) actions.setDraft(key, input)
      // Its files too (work 126): the client still holds them, and one that
      // failed (the server refused the message for it) shows why, to be taken out.
      const ids = e.kind === 'turn' ? e.attachments : e.body.attachments
      if (ids?.length && !get().draftAttachments[key]?.length) {
        setDraftAttachments(key, ids)
        if (e.kind === 'session' && !get().startSession) set({ startSession: e.sessionId })
      }
    }
    const billing = host.billing
    toast({
      text: `${what}: ${sayFailure(f)}`,
      tone: 'error',
      action: billing && OUT_OF_CREDITS.has(f.code) ? { label: 'Add credits', run: () => host.openExternal(billing) } : undefined,
    })
  }
  // The composer a session's messages are typed in.
  // A refused message's files, by its id, while this page holds them.
  const refusedFiles = new Map<string, string[]>()
  const draftKeyOf = (sid: string) => `t:${sid}`
  const setDraftAttachments = (key: string, ids: string[]) => {
    const draftAttachments = { ...get().draftAttachments }
    if (ids.length) draftAttachments[key] = ids
    else delete draftAttachments[key]
    set({ draftAttachments })
  }
  // The session a composer's files are uploaded to (work 126, D8): the start
  // box's is made at its first file, and is the one `start` then creates.
  const sessionOf = (key: string): string | null => {
    if (key === 'new') {
      const id = get().startSession ?? makeId('cs')
      if (id !== get().startSession) set({ startSession: id })
      return id
    }
    return key.startsWith('t:') ? key.slice(2) : null
  }
  // The bytes of the files attached in this page, for their thumbnails: in
  // memory only, and dropped with the client's record.
  const blobs = new Map<string, Blob>()
  let uploading = false
  const onAttachments = (attachments: PendingAttachment[]) => {
    for (const id of [...blobs.keys()]) if (!attachments.some((a) => a.id === id)) blobs.delete(id)
    set({ attachments })
    const now = attachments.some((a) => a.state === 'queued' || a.state === 'uploading')
    if (now !== uploading) host.busy?.(now)
    uploading = now
  }
  // What was kept names files by id: one the client does not hold (sent or
  // removed in another tab, or dropped for its age) leaves no chip behind.
  const dropUnknown = (attachments: PendingAttachment[]) => {
    const held = new Set(attachments.map((a) => a.id))
    const draftAttachments: Record<string, string[]> = {}
    for (const [key, ids] of Object.entries(get().draftAttachments)) {
      const known = ids.filter((id) => held.has(id))
      if (known.length) draftAttachments[key] = known
    }
    set({ draftAttachments, ...(draftAttachments.new ? {} : { startSession: null }) })
  }
  // The ids a composer sends: the ones the client still holds, in order.
  const attachmentsOf = (key: string): string[] | undefined => {
    const held = new Set(get().attachments.map((a) => a.id))
    const ids = (get().draftAttachments[key] ?? []).filter((id) => held.has(id))
    return ids.length ? ids : undefined
  }

  // ---- conversations ----

  // The hot path's times (design 022, 8.2), one fact per turn, and each thread's opening (work 184), to the
  // API's telemetry; never fails anything.
  const tell = (fact: { name: string; data: Record<string, string | number> }) =>
    void host.api
      .fetch('/telemetry', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(fact) })
      .catch(() => {})
  const paints = {
    now: () => Date.now(),
    afterPaint: (fn: () => void) => void (typeof requestAnimationFrame === 'function' ? requestAnimationFrame(() => fn()) : setTimeout(fn, 0)),
    visible: () => typeof document === 'undefined' || document.visibilityState === 'visible',
  }
  const meter = hotPathMeter({ ...paints, clock: () => client.clock?.() ?? null, report: (t) => tell(appTurnFact(t)) })
  const opens = openMeter({
    ...paints,
    state: (sid) => (get().convos[sid]?.loaded ? 'loaded' : get().missing[sid] || get().unopened[sid] ? 'gone' : 'waiting'),
    report: (x) => tell(appOpenFact(x)),
  })
  opens.at(get().loc.thread, { from: navigationStart() })
  stops.push(store.subscribe(opens.changed))
  // A new thread's workspace, readied while its first message is typed (work 184).
  const prepare = preparer({
    now: paints.now,
    ask: async () => {
      const r = await host.api.fetch('/prepare', { method: 'POST' })
      return r.ok ? ((await r.json()) as { computer: ComputerAhead | null }).computer : null
    },
  })
  const typing = typingMeter({ now: paints.now })
  // A composer's message went: its text is cleared, and how long it was typed returned.
  const takeDraft = (key: string) => {
    const typingMs = typing.sent(key)
    actions.setDraft(key, '')
    return typingMs
  }
  if (typeof document !== 'undefined') {
    const changed = () => (meter.visibilityChanged(), opens.visibilityChanged())
    document.addEventListener('visibilitychange', changed)
    stops.push(() => document.removeEventListener('visibilitychange', changed))
  }
  const { watching, begin, watch, earlier, ahead, recall } = watchConversations({ client, store, onServer, meter })
  const above = readAbove({ client, store })

  // ---- a newer build ----

  // The server serves a newer shell than this page's: it reloads at the next quiet moment, when the
  // page is hidden or the person moves to another page, with nothing unsent (kept writes survive a
  // reload, but a file being uploaded does not), and no first message to a bot waiting for its conversation.
  function reloadIfStale() {
    if (get().stale && !first.size && get().attachments.every((a) => a.state === 'ready' || a.state === 'failed')) host.build?.reload()
  }
  function watchBuild(): () => void {
    const b = host.build
    if (!b || typeof document === 'undefined') return () => {}
    const check = () => {
      if (get().stale) return
      b.newer().then(
        (newer) => {
          if (newer) {
            set({ stale: true })
            if (document.visibilityState === 'hidden') reloadIfStale()
          }
        },
        () => {},
      )
    }
    const shown = () => (document.visibilityState === 'visible' ? check() : reloadIfStale())
    document.addEventListener('visibilitychange', shown)
    const every = setInterval(check, 15 * 60_000)
    check()
    return () => {
      document.removeEventListener('visibilitychange', shown)
      clearInterval(every)
    }
  }

  // ---- start ----

  let closed = false
  void client.ready.then(async () => {
    // The open thread is taken from the device before the first frame, so a reload draws the list
    // and the conversation at once, not one after the other (work 178).
    const here = get().loc.thread
    if (here) await recall(here)
    if (closed) return
    stops.push(client.feed(['session', 'schedule', 'need', 'note', 'highlight', 'arrangement', 'result', 'proposal', 'doc', 'read', 'pref', 'machine', 'op']).subscribe(onFrame))
    stops.push(client.pending().subscribe((pending) => recompose({ pending })))
    stops.push(client.attachments().subscribe(onAttachments))
    stops.push(client.failures.subscribe(onFailure))
    stops.push((o.wake ?? pageWake)(hurry))
    stops.push(watchBuild())
    stops.push(client.status.subscribe((status) => set({ status })))
    unheld()
    dropUnknown(client.attachments().get())
    set({ ready: true, status: client.status.get(), pending: client.pending().get(), attachments: client.attachments().get() })
    recompose()
  })
  stops.push(
    store.subscribe((s, p) => {
      if (KEPT.some((k) => s[k] !== p[k])) o.kept?.set(JSON.stringify(Object.fromEntries(KEPT.map((k) => [k, s[k]]))))
    }),
  )

  const stopIfWorking = (sid: string) => {
    const st = get().rows.session.get(sid)?.status
    if (st === 'running' || st === 'starting') settle(client.interrupt(sid))
  }
  // Where the page lands when the open thread goes away (done, deleted): the thread above it, else home.
  const leave = (sid: string, gone: Set<string>) => {
    const open = get().loc.thread
    if (!open || !gone.has(open)) return
    const ix = ixOf(get().rows)
    const up = derive.ancestorsOf(ix, sid).find((a) => !gone.has(a.id))
    go(up ? { ...NOWHERE, thread: up.id } : NOWHERE)
  }
  function closePane() {
    const loc = { ...get().loc, pane: null }
    if (!get().loc.pane) return
    set({ loc })
    if (!host.location.back?.()) host.location.set(loc, { replace: true })
  }
  const linkOf = (loc: Place): string | null => (host.link && loc.thread ? host.link({ ...NOWHERE, ...loc }) : null)
  const titleOf = (sid: string) => get().rows.session.get(sid)?.title || 'the thread'

  // A message typed in this composer starts a thread: home's box unless it is sent to a thing, and the palette's.
  const startsThread = (key: string) => key === 'pal' || (key === 'new' && !get().scope)

  const actions = {
    // -- going places (only ever on the person's click, R22) --
    // `at`: the place in it to land on (a need's anchor, a passage), scrolled to and marked. `to`: what stands
    // above the box there.
    openThread(sid: string, at?: { at: number | null; call: string | null; q?: string | null }, to?: Landing) {
      go({ ...NOWHERE, thread: sid, at: at?.at ?? null, call: at?.call ?? null, q: at?.q ?? null }, { to })
    },
    // A bot's Settings, or its About.
    openSettings(sid: string, opt?: { replace?: boolean }) {
      go({ ...NOWHERE, thread: sid, settings: true }, opt)
    },
    // A thread that has no Settings, asked for by their address: the address becomes its own.
    leaveSettings(sid: string) {
      go({ ...NOWHERE, thread: sid }, { replace: true })
    },
    // Home, its box focused when `start`.
    openHome(start = false) {
      go({ ...NOWHERE, start })
    },
    openStart,
    // On a phone, the list, what is in the thread, or search, over the place; back puts it away.
    openPane(pane: Pane) {
      const loc = { ...get().loc, pane }
      set({ loc })
      host.location.set(loc)
    },
    closePane,
    // Back, as the browser's button and the phone's swipe go: the host's history when it has one.
    back() {
      if (!host.location.back?.()) go({ ...NOWHERE, thread: get().loc.result || get().loc.settings ? get().loc.thread : null })
    },
    // A thread a link named that could not be read: read it again.
    retryThread(sid: string) {
      set({ unopened: without(get().unopened, sid) })
      lookUp(sid)
    },
    openResult(r: ResultRow) {
      // A preview opens in the browser: the app's shell allows no frames (spec 24.2).
      if (r.type === 'preview') return host.openExternal(r.ref)
      // A file at an address opens there; one in the workspace opens in the review pane.
      if ((r.type === 'file' || r.type === 'document') && /^https?:/.test(r.ref)) return host.openExternal(r.ref)
      const s = get()
      // A device opens in the side column of the page it is opened from, when it is that thread's or
      // one under it; else on its own thread's page.
      if (r.type === 'device') {
        const page = s.loc.thread
        const ix = ixOf(s.rows)
        const here = page && (page === r.sessionId || derive.ancestorsOf(ix, r.sessionId).some((a) => a.id === page))
        if (here && !s.loc.result) {
          set({ device: { page, sid: r.sessionId }, doc: null, schedule: null, sideHidden: false })
          return after()
        }
        go({ ...NOWHERE, thread: r.sessionId })
        return set({ device: { page: r.sessionId, sid: r.sessionId }, doc: null, schedule: null, sideHidden: false })
      }
      go({ ...NOWHERE, thread: s.loc.thread, result: r.id })
    },
    closeResult() {
      const s = get()
      if (s.loc.result) go({ ...s.loc, at: null, call: null, q: null, result: null })
    },
    closeDevice() {
      set({ device: null })
    },
    // The thing's Doc, in the side column of the page it is opened from.
    openDoc() {
      const page = get().loc.thread
      if (page) set({ doc: page, device: null, schedule: null, sideHidden: false })
    },
    closeDoc() {
      set({ doc: null })
    },
    // What a bot did on its own (its own log), in place of the reader's conversation with it on its page (design 028 8.3).
    openOwn() {
      const page = get().loc.thread
      if (page) set({ own: page })
    },
    closeOwn() {
      set({ own: null })
    },
    // A page more of what is above a bot's line: its own log before it was one.
    earlierAbove(bot: string) {
      const from = get().rows.session.get(bot)?.botFromSeq
      if (typeof from === 'number') void above.earlier(bot, from)
    },
    // -- schedules (design 027 4.2, 4.3) --
    // One schedule, in the side column of its thread's page, which is opened when it is not there already.
    // `pane`: on a phone, where the column is a pane over the thread.
    openSchedule(s: ScheduleRow, pane = false) {
      if (get().loc.thread !== s.sessionId || get().loc.result) go({ ...NOWHERE, thread: s.sessionId })
      set({ schedule: { page: s.sessionId, id: s.id }, device: null, doc: null, sideHidden: false })
      if (pane && get().loc.pane !== 'side') actions.openPane('side')
    },
    closeSchedule() {
      set({ schedule: null })
    },
    openScheduled() {
      go({ ...NOWHERE, scheduled: true })
    },
    openBots() {
      go({ ...NOWHERE, bots: true })
    },
    changeSchedule(s: ScheduleRow, change: Omit<MutationArgs['schedule.change'], 'sid' | 'scheduleId'>) {
      const sent = mutate('schedule.change', { sid: s.sessionId, scheduleId: s.id, ...change })
      const ended = change.status === 'active' && over(s, s.when.type === 'event' ? get().rows.result.get(s.when.resultId)?.state : null)
      if (change.status) toast({ text: change.status === 'paused' ? 'Schedule paused' : ended ? 'Its time has passed, so the schedule ended' : 'Schedule resumed', undo: () => undoOf(sent) })
    },
    stopSchedule(s: ScheduleRow) {
      const sent = mutate('schedule.end', { sid: s.sessionId, scheduleId: s.id })
      if (get().schedule?.id === s.id) set({ schedule: null })
      toast({ text: 'Schedule stopped', undo: () => undoOf(sent) })
    },
    // Resolved when it has started, or was refused, which is said.
    async runSchedule(s: ScheduleRow) {
      try {
        await mutate('schedule.fire', { sid: s.sessionId, scheduleId: s.id }).settled
        toast({ text: 'Run started' })
      } catch {
        // onFailure
      }
    },
    // Its runs, newest first: read when shown, as the feed carries only the last (design 027 7.3).
    scheduleRuns: (s: ScheduleRow, cursor?: string | null) => client.schedules.runs.list(s.sessionId, s.id, { limit: 50, ...(cursor ? { cursor } : {}) }),
    toggleSide() {
      set({ sideHidden: !get().sideHidden })
      after()
    },
    setSideWidth(px: number) {
      set({ sideWidth: Math.round(px) })
    },
    toggleList() {
      set({ listHidden: !get().listHidden })
    },
    // A thing's threads in the list. `open`: what it shows now (unset is open while the open thread is in it).
    toggleThing(sid: string, open: boolean) {
      set({ openThings: { ...get().openThings, [sid]: !open } })
    },
    toggleFinished(sid: string) {
      const s = get()
      set({ finishedOpen: { ...s.finishedOpen, [sid]: !s.finishedOpen[sid] } })
    },
    toggleDone() {
      set({ doneOpen: !get().doneOpen })
      if (get().doneNext === undefined) void actions.loadDone()
    },
    toggleEarlier() {
      set({ earlierOpen: !get().earlierOpen })
      if (get().earlierNext === undefined) void actions.loadEarlier()
    },
    // Home's box sends to this thing, or starts something new (null): a thread, or a bot.
    setScope(scope: string | null, bot = false) {
      set({ scope, startBot: bot })
    },
    setStartPersonal(startPersonal: boolean) {
      set({ startPersonal })
    },
    setListMode(listMode: ListMode) {
      set({ listMode })
    },
    setStartSettings(patch: SettingsPatch) {
      set({ startSettings: { ...get().startSettings, ...patch } })
    },
    setDraft(key: string, text: string) {
      typing.changed(key, get().drafts[key] ?? '', text)
      if (text && startsThread(key)) prepare.ask()
      const drafts = { ...get().drafts }
      if (text) drafts[key] = text
      else delete drafts[key]
      set({ drafts })
    },
    setTheme(theme: Theme) {
      set({ theme })
    },
    setReviewMode(reviewMode: 'summary' | 'full') {
      set({ reviewMode })
    },
    setPreviewsHidden(previewsHidden: boolean) {
      set({ previewsHidden })
    },
    setPalette(palette: boolean) {
      if (!palette && get().loc.pane === 'search') return closePane()
      set({ palette })
    },
    // Opens the find bar in the open thread, or puts the caret back in it.
    openFind(q?: string) {
      const sid = talkOf(get())
      if (!sid) return
      const was = get().find
      set({ find: { sid, q: q ?? was?.q ?? '', n: (was?.n ?? 0) + 1 } })
    },
    closeFind() {
      set({ find: null })
    },
    setKeysSheet(keysSheet: boolean) {
      set({ keysSheet })
    },
    toast,
    dismissToast,
    // The address of a thread or a place in it, for a person or an agent. It grants nothing.
    canLink: !!host.link,
    linkOf,
    // The clipboard has the address, and, for a box that takes rich text, the thread's name linked to it.
    copyLink(loc: Place) {
      const url = linkOf(loc)
      if (!url || !loc.thread) return
      const name = titleOf(loc.thread)
      const plain = () => navigator.clipboard.writeText(url)
      const rich = () =>
        navigator.clipboard.write([
          new ClipboardItem({
            'text/plain': new Blob([url], { type: 'text/plain' }),
            'text/html': new Blob([`<a href="${escaped(url)}">${escaped(name)}</a>`], { type: 'text/html' }),
          }),
        ])
      const copied = typeof ClipboardItem === 'undefined' ? plain() : rich().catch(plain)
      copied.then(
        () => {
          toast({ text: `Link copied: ${name}` })
          trackLinkCopied('thread', loc.thread ?? undefined)
        },
        () => toast({ text: 'Could not copy the link', tone: 'error' }),
      )
    },

    // A passage of a message, marked or no longer (work 194): the thread keeps it, for everyone who reads it.
    highlight(sid: string, seq: number, passage: string, on: boolean) {
      mutate('highlight.set', { highlightId: makeId('hl'), sid, seq, passage, on })
    },

    // -- talking --
    // A1, A22: the agent decides what this becomes; `open` lands on it. The
    // start box's files were uploaded to `startSession` (D8): that is the id.
    // `draftKey`: the composer it was typed in, cleared here. `parent`: the thread it starts under,
    // named on its create. `replace`: it takes the place it was started from, in the host's history.
    start(input: string, opt: { open: boolean; draftKey?: string; parent?: string | null; settings?: SettingsPatch; replace?: boolean }) {
      const attachments = attachmentsOf('new')
      const id = attachments ? (get().startSession ?? undefined) : undefined
      // A new top-level thread, from home's box or the palette, is the organization's to read unless the person made
      // it personal (work 221). One under a thread takes that thread's access.
      const access = !opt.parent ? { access: { mode: get().startPersonal ? ('owner' as const) : ('org' as const) } } : {}
      const r = client.createSession({ id, input, ...(opt.parent ? { parent: opt.parent } : {}), ...opt.settings, ...access, attachments })
      meter.sent(r.id, r.turnId, { newThread: true, typingMs: opt.draftKey ? takeDraft(opt.draftKey) : undefined, ...prepare.started() })
      setDraftAttachments('new', [])
      set({ startSession: null, startPersonal: false, ...(opt.draftKey === 'new' && { startSettings: {}, startBot: false }) })
      settle(r)
      if (opt.open) go({ ...NOWHERE, thread: r.id }, { started: true, replace: opt.replace })
      return r.id
    },
    // Home's box, a bot chosen (design 028 4.1): the bot is made, and what they wrote is the first message of
    // their conversation with it. Until the bot is there, home's box keeps what was written. Once it is, the words
    // are the bot's page's: a conversation that cannot be had leaves them in that page's box to send again, so a
    // second try never makes a second bot.
    async startBot(input: string, opt?: { settings?: SettingsPatch; replace?: boolean }) {
      if (makingBot) return
      makingBot = true
      let bot: string
      try {
        bot = (await client.bots.create(opt?.settings)).id
      } catch (e) {
        makingBot = false
        return void toast({ text: `The bot was not started: ${e instanceof Refused ? sayFailure(e) : 'something went wrong'}`, tone: 'error' })
      }
      made.add(bot)
      const key = `t:${bot}`
      setDraftAttachments(key, get().draftAttachments.new ?? [])
      actions.setDraft('new', '')
      setDraftAttachments('new', [])
      set({ startSession: null, startSettings: {}, startBot: false })
      makingBot = false
      sync()
      const sent = sendFirst(bot, input, { draftKey: key, back: key })
      go({ ...NOWHERE, thread: bot }, { started: true, replace: opt?.replace })
      await sent
    },
    // Elsewhere (work 182): the person says only that it is not for this thread, and their actor finds
    // where it goes. They stay where they are, and so does what they wrote, saying where it went: the `route` op (store/routes.ts).
    elsewhere(from: string, text: string) {
      const seq = get().convos[from]?.events.slice(-1)[0]?.seq ?? get().rows.session.get(from)?.lastSeq
      mutate('say', { text, from: { sid: from, ...(seq ? { seq } : {}) } })
    },
    // More people read the chosen thread: the person says go.
    confirmRoute(opId: string) {
      mutate('route.confirm', { opId })
    },
    // Not that: the person says where after all. Null: the thread it was written in.
    correctRoute(r: RouteView, to: To | null) {
      const where = !to ? (r.from ? { to: r.from } : {}) : to.kind === 'thread' ? { to: to.id } : to.under && r.from ? { under: r.from } : {}
      mutate('route.correct', { opId: r.id, ...where })
    },
    dropRoute(opId: string) {
      set({ routesSeen: [...get().routesSeen.slice(-49), opId] })
    },
    places: (but: string | null) => placesView(get().rows, me, list(), but),
    // A2, A3: a reply to a working agent steers it, read at its next step;
    // `now` stops what it is doing so it reads this at once (work 134).
    // `draftKey`: the composer it was typed in, cleared here, whose files go
    // with it (work 126); the message waits for their uploads.
    send(to: string, input: string, opt?: { now?: boolean; draftKey?: string }) {
      // What is written to a bot goes to the writer's conversation with it (design 028 4.1), made now when this is their first.
      const chat = chatIn(get(), to)
      // No one writes in the bot's own thread: when the conversation cannot be had, what was written stays in the box.
      if (!chat)
        return void sendFirst(to, input, {
          ...opt,
          back: opt?.draftKey ?? `t:${to}`,
        })
      const sid = chat
      const st = get().rows.session.get(sid)?.status
      const busy = st === 'running' || st === 'starting'
      let attachments = opt?.draftKey ? attachmentsOf(opt.draftKey) : undefined
      // A composer whose files were uploaded for another session (home's box, sent to a thing: its
      // files went up for a new thread, D8): they go up again for this one, from the bytes this page
      // holds. One it no longer holds (after a reload) stays in the box.
      const kept: string[] = []
      if (attachments && opt?.draftKey && sessionOf(opt.draftKey) !== sid) {
        const { again, kept: stay } = uploadedFor(sid, attachments)
        kept.push(...stay)
        if (kept.length && !again.length && !input) return
        attachments = again.length ? again : undefined
        if (opt.draftKey === 'new' && !kept.length) set({ startSession: null })
      }
      if (opt?.draftKey) setDraftAttachments(opt.draftKey, kept)
      const r = client.send(sid, input, { ifBusy: busy ? (opt?.now && !isCompacting(get().convos[sid]?.events ?? []) ? 'interrupt' : 'steer') : undefined, attachments })
      meter.sent(sid, r.turnId, { newThread: false, typingMs: opt?.draftKey ? takeDraft(opt.draftKey) : undefined })
      settle(r)
    },
    // Files for a composer's next message (work 126): uploaded at once by the
    // client, ahead of the message. The limits are the server's: a file it
    // refuses shows as a failed chip with its reason.
    attach(draftKey: string, files: Iterable<Blob>) {
      if (!get().canAttach) return
      const sid = sessionOf(draftKey)
      if (!sid) return
      if (startsThread(draftKey)) prepare.ask()
      const ids = [...(get().draftAttachments[draftKey] ?? [])]
      for (const file of files) {
        if (ids.length >= ATTACHMENTS_PER_MESSAGE) {
          toast({ text: `A message can carry at most ${ATTACHMENTS_PER_MESSAGE} files`, tone: 'error' })
          break
        }
        try {
          const { id } = client.attach(sid, file)
          blobs.set(id, file)
          ids.push(id)
        } catch (e) {
          const name = (file as File).name || 'A file'
          toast({ text: `${name} was not attached: ${e instanceof Refused ? sayFailure(e) : 'something went wrong'}`, tone: 'error' })
        }
      }
      setDraftAttachments(draftKey, ids)
    },
    removeAttachment(draftKey: string, id: string) {
      setDraftAttachments(draftKey, (get().draftAttachments[draftKey] ?? []).filter((x) => x !== id))
      void client.removeAttachment(id)
    },
    // The bytes of a file attached in this page; none after a reload.
    attachmentBlob: (id: string): Blob | undefined => blobs.get(id),
    answer(sid: string, askId: string, answer: Answer) {
      settle(client.answer(sid, askId, answer))
    },
    dismissAsk(sid: string, askId: string) {
      settle(client.dismiss(sid, askId))
    },
    // A message the host refused ("Not sent") stays in the session's inbox
    // until dismissed: the same dismiss, naming the entry (spec 40.2 step 6).
    dismissUnsent(sid: string, entryId: string) {
      settle(client.dismiss(sid, entryId))
    },
    // Takes back a message the agent has not read yet, by its key (the turnId
    // it was sent with). `edit`: its words go back in the composer, after
    // anything typed there since. Too late (read meanwhile): it stays, and says so.
    async withdraw(sid: string, item: { key: string; text: string; attachments?: readonly unknown[] }, opt?: { edit?: boolean }) {
      try {
        await client.withdraw(sid, item.key)
      } catch (e) {
        const read = e instanceof Refused && e.code === 'turn_not_cancellable'
        // Read already: the card is stale, so it goes from the dock and stands in the conversation.
        if (read) set((s) => ({ readByAgent: { ...s.readByAgent, [item.key]: true } }))
        toast({ text: read ? 'The agent already read it' : `Not taken back: ${e instanceof Refused ? sayFailure(e) : 'something went wrong'}`, tone: 'error' })
        return
      }
      if (!opt?.edit) return
      const key = draftKeyOf(sid)
      const typed = get().drafts[key]?.trim()
      actions.setDraft(key, typed ? `${get().drafts[key]}\n\n${item.text}` : item.text)
      if (item.attachments?.length) toast({ text: 'Its files were not kept: attach them again' })
    },
    // A refused message, sent again as it was, with its files when this page still holds them;
    // the box is left as it is. Several go in the order they were written.
    sendAgain(sid: string, refused: { id: string; text: string }[]) {
      const st = get().rows.session.get(sid)?.status
      const busy = st === 'running' || st === 'starting'
      for (const r of refused) {
        const attachments = refusedFiles.get(r.id)
        refusedFiles.delete(r.id)
        settle(client.send(sid, r.text, { ifBusy: busy ? 'steer' : undefined, attachments }))
        settle(client.dismiss(sid, r.id))
      }
    },
    // A refused message taken back into its box to change: the box's own text, typed since,
    // stays after it, and the refused copy goes, so there is one to edit.
    editUnsent(sid: string, refused: { id: string; text: string }[]) {
      const key = draftKeyOf(sid)
      const typed = get().drafts[key]?.trim()
      actions.setDraft(key, [...refused.map((r) => r.text), ...(typed ? [get().drafts[key]] : [])].join('\n\n'))
      const files = refused.flatMap((r) => refusedFiles.get(r.id) ?? [])
      if (files.length) setDraftAttachments(key, [...(get().draftAttachments[key] ?? []), ...files])
      for (const r of refused) {
        refusedFiles.delete(r.id)
        settle(client.dismiss(sid, r.id))
      }
    },
    // "Send now" for messages waiting on the running turn: it stops, and the agent starts again from
    // what is waiting (work 134). Never a compaction: the next turn would only start it over.
    sendNow(sid: string) {
      if (!isCompacting(get().convos[sid]?.events ?? [])) settle(client.interrupt(sid))
    },
    stop(sid: string) {
      settle(client.interrupt(sid))
    },
    // The model, effort or mode of an open session (spec 19.1). A bot's model and effort are the bot's, and its conversations take them: asked of a conversation, the server
    // refuses (`is_conversation`), so one's are set on its bot.
    setSettings(sid: string, settings: SettingsPatch) {
      const ix = ixOf(get().rows)
      settle(client.settings((derive.isConversation(ix, sid) && ix.threads.get(sid)?.parentSession) || sid, settings))
    },
    // Who can open a thread of one's own (work 221): the team, or its owner alone. Said, with an undo.
    setAccess(sid: string, mode: 'org' | 'owner') {
      const was = get().rows.session.get(sid)?.access?.mode === 'org' ? 'org' : 'owner'
      settle(client.settings(sid, { access: { mode } }))
      toast({
        text: mode === 'org' ? 'Shared with your team' : 'Now personal: only you can open it',
        undo: () => settle(client.settings(sid, { access: { mode: was } })),
      })
    },
    // A secret goes to the session's sealed store, never through the
    // conversation; the agent's next message then closes its ask.
    async setSecret(sid: string, name: string, secret: { value: string; file: boolean }) {
      await client.setSecret(sid, name, secret)
      // Queued, not steered: a turn still running finishes before it reads this.
      const st = get().rows.session.get(sid)?.status
      settle(
        client.send(
          sid,
          `Secret $${name} is set for this session. It is available in your next command${secret.file ? ' as the path of a file holding it' : ''}. Continue.`,
          { ifBusy: st === 'running' || st === 'starting' ? 'queue' : undefined },
        ),
      )
    },

    // A connection ask (work 080): the person's own connections for the service, and a grant of
    // one to this thread or all their threads. As with a secret, the next message closes the ask.
    connectionOptions(sid: string, service: string) {
      return client.connectionOptions(sid, service)
    },
    async grantConnection(sid: string, service: { id: string; name: string }, grant: { connectionId: string; scope: 'session' | 'user' }) {
      await client.grantConnection(sid, service.id, grant)
      const st = get().rows.session.get(sid)?.status
      // A connector's name is some member's words: quoted, so the agent does not read it as this person's.
      const name = service.id.startsWith('cn_') ? `"${service.name}"` : service.name
      settle(
        client.send(sid, `You can use ${name} ${grant.scope === 'user' ? 'in all my threads' : 'here'}. Continue.`, {
          ifBusy: st === 'running' || st === 'starting' ? 'queue' : undefined,
        }),
      )
    },

    // -- threads --
    // Marks it Done, and with it every open thread under it (026 5.4: the page says so first).
    // `stay`: the page stays where it is. Undo opens them all again, but for what is closed for good (`final`).
    done(sid: string, opt?: { stay?: boolean; final?: boolean }) {
      const ix = ixOf(get().rows)
      const t = ix.threads.get(sid)
      if (!t || derive.isDone(t)) return
      const closed = [t, ...derive.closedByDone(ix, sid).threads]
      for (const c of closed) stopIfWorking(c.id)
      const sent = mutate('thread.done', { sid })
      if (!opt?.stay) leave(sid, new Set(closed.map((c) => c.id)))
      toast({
        text: opt?.final ? `Closed ${titleOf(sid)}` : closed.length > 1 ? `Marked done, with ${closed.length - 1} under it` : 'Marked done',
        undo: opt?.final ? undefined : () => undoOf(sent),
      })
    },
    reopen(sid: string) {
      mutate('thread.reopen', { sid })
    },
    rename(sid: string, title: string) {
      if (title.trim()) mutate('thread.rename', { sid, title: title.trim() })
    },
    // Shows or hides a thing on a thread's page; the thing itself, and every other page, stay as they are.
    setVisible(sid: string, thing: string, visible: boolean) {
      const sent = mutate('page.set', { sid, items: [{ id: thing, visible }] })
      toast({ text: visible ? 'Shown on this page' : 'Hidden from this page', undo: () => undoOf(sent) })
    },
    // Under another thread, or out to the top (null). What would loop or go too deep is said, not sent.
    place(sid: string, parent: string | null) {
      const ix = ixOf(get().rows)
      const t = ix.threads.get(sid)
      if (!t) return
      const from = derive.ancestorsOf(ix, sid)[0]?.id ?? null
      if (from === parent) return
      const refused = derive.placeRefusal(ix, sid, parent, THREAD_DEPTH_MAX)
      if (refused)
        return toast({
          text: refused === 'cycle' ? 'A thread cannot go under one of its own' : refused === 'not_top' ? 'A bot stays at the top level' : `Threads go at most ${THREAD_DEPTH_MAX} deep`,
          tone: 'error',
        })
      mutate('thread.place', { sid, parent })
      toast({
        text: parent ? `Moved under ${titleOf(parent)}` : 'Moved out',
        undo: () => mutate('thread.place', { sid, parent: from }),
      })
    },
    // The open threads it could go under (Move under…): the list's things and loose ones and the open
    // threads under them, less where it is and what would loop or go too deep.
    targets(sid: string): ThreadView[] {
      const rows = get().rows
      const ix = ixOf(rows)
      const from = derive.ancestorsOf(ix, sid)[0]?.id ?? null
      const l = list()
      const out: ThreadView[] = []
      const walk = (t: ThreadView) => {
        if (t.id !== sid && t.id !== from && !derive.placeRefusal(ix, sid, t.id, THREAD_DEPTH_MAX)) out.push(t)
        if (t.id !== sid) for (const k of underView(rows, me, t.id).open) walk(k)
      }
      for (const t of openTops(l)) walk(t)
      return out
    },
    keep(sid: string, keep: boolean) {
      mutate('thread.keep', { sid, keep })
    },
    // Pinned (a pref of the person's, so on all their devices): between Bots and Threads. A pinned thread is
    // also kept, so it does not age into Earlier; unpinned, it may again.
    pin(sid: string, on: boolean) {
      const rows = get().rows
      const pins = pinsOf(rows, me).filter((id) => id !== sid && rows.session.has(id))
      mutate('pref.set', { key: PINNED, value: on ? [sid, ...pins] : pins })
      mutate('thread.keep', { sid, keep: on })
    },
    // Its conversation, Doc, schedules and the threads under it stay as they are, either way (design 028 4.1).
    setBot(sid: string, bot: boolean) {
      const sent = mutate('thread.bot', { sid, bot })
      // Said once it is so: the server may refuse, which is said instead.
      sent.op.then(
        () => toast({ text: bot ? 'It is a bot now' : 'It is a thread again', undo: () => undoOf(sent) }),
        () => {},
      )
    },
    // `threads`: what becomes of the threads under it, owed when it has any: kept ones go to the top.
    deleteThread(sid: string, threads?: 'keep' | 'delete') {
      const ix = ixOf(get().rows)
      const gone = new Set([sid, ...(threads === 'delete' ? derive.descendantsOf(ix, sid).map((d) => d.id) : [])])
      for (const id of gone) stopIfWorking(id)
      leave(sid, gone)
      const kids = derive.childrenOf(ix, sid).length
      mutate('thread.delete', kids ? { sid, threads: threads ?? 'keep' } : { sid })
    },
    // A need answered by one of its options (an index into them) or by words (026 5.2). `box`: the draft
    // the words were typed as, where that is not the thread's own box.
    answerNeed(needId: string, answer: { option: number } | { text: string }, box?: string) {
      if (box) answeredIn.set(needId, box)
      else answeredIn.delete(needId)
      mutate('need.answer', { needId, ...answer })
    },
    // Merged three ways when the Doc moved meanwhile (spec 22.3). `sid`: the thread whose Doc it is.
    async saveDoc(sid: string, text: string, base: { rev: number; text: string }): Promise<{ conflicts: number }> {
      return saveMerged({ get, me, mutate, toast, send: (to, input) => actions.send(to, input) }, sid, text, base)
    },

    // -- suggestions and undo --
    // `stay`: as for `done`.
    accept(proposalId: string, opt?: { stay?: boolean }) {
      const p = get().rows.proposal.get(proposalId)
      if (p?.type !== 'done' && p?.type !== 'wrap') return void mutate('proposal.accept', { proposalId })
      // Accepting a finish is Done, cascade and all.
      const ix = ixOf(get().rows)
      const closed = [p.target, ...derive.closedByDone(ix, p.target).threads.map((t) => t.id)]
      for (const id of closed) stopIfWorking(id)
      const sent = mutate('proposal.accept', { proposalId })
      if (!opt?.stay) leave(p.target, new Set(closed))
      toast({ text: 'Marked done', undo: () => undoOf(sent) })
    },
    // Collapses what stands above the box to one line, on this device, until the person opens it (work 189).
    foldSummary(sid: string, folded: boolean) {
      const summaryFolded = { ...get().summaryFolded }
      if (folded) summaryFolded[sid] = true
      else delete summaryFolded[sid]
      set({ summaryFolded })
    },
    // Takes away a question or a proposed Done unanswered. Nothing is sent to the agent; the summary stays.
    dismissStep(sid: string, on: { needId: string } | { proposalId: string }) {
      const sent = mutate('page.dismiss', { sid, ...on })
      toast({ text: 'needId' in on ? 'Question dismissed' : 'Suggestion dismissed', undo: () => undoOf(sent) })
    },
    dismissProposal(proposalId: string) {
      mutate('proposal.dismiss', { proposalId })
    },
    // A merge is undone on GitHub: its revert.
    undo(opId: string) {
      const op = get().rows.op.get(opId)
      if (op?.name === 'result.merge') return actions.revert((op.args as { resultId: string }).resultId)
      mutate('undo', { opId })
    },
    // Work 118: one click merges the pull request as the person saw it. Nothing is asked first; Undo reverts it.
    // `head`: the commit they saw, where it was pressed a moment ago (a phone's Undo).
    merge(resultId: string, head = get().rows.result.get(resultId)?.pull?.head) {
      const r = get().rows.result.get(resultId)
      if (!r || !mergeable(r)) return
      const unmerged = { ...get().unmerged }
      delete unmerged[resultId]
      set({ unmerged })
      // `at`: when they clicked, so one queued offline does not land much later.
      const sent = mutate('result.merge', { resultId, ...(head ? { head } : {}), at: Date.now() })
      const n = pullNumber(r) ?? ''
      sent.settled.then(
        () => {
          // Theirs offers Undo. One found already merged (on GitHub, or by someone else) is not theirs to undo.
          const mine = get().rows.result.get(resultId)?.pull?.merge?.by === `user:${me}`
          toast(mine ? { text: `Merged #${n}`, undo: () => actions.revert(resultId) } : { text: `#${n} was already merged` })
        },
        () => {},
      )
    },
    revert(resultId: string) {
      const r = get().rows.result.get(resultId)
      if (!r || r.state !== 'merged' || underWay(r)) return
      mutate('result.revert', { resultId }).settled.then(
        () => {
          const now = get().rows.result.get(resultId)
          const revert = now ? revertOf(now) : null
          if (!revert) return
          if (revert.merged) toast({ text: `Reverted with #${revert.number}` })
          else toast({ text: `Not reverted: #${revert.number} is open on GitHub${revert.why ? ` (${revert.why.replace(/\.$/, '')})` : ''}`, tone: 'error' })
        },
        () => {},
      )
    },
    // Z: the last thing that offered an Undo.
    undoLast() {
      const t = [...get().toasts].reverse().find((x) => x.undo)
      if (!t) return false
      t.undo!()
      dismissToast(t.id)
      return true
    },

    // -- reads that are not streams --
    ...serverReads({ client, fetch: (path, init) => host.api.fetch(path, init), store, addUnder, toast }),
    ...botCalls({ client, store, addUnder }),
    openExternal(url: string) {
      host.openExternal(url)
    },
  }

  return {
    host,
    client,
    me,
    store,
    get,
    list,
    thread: (sid: string) => threadView(get().rows, me, sid),
    under: (sid: string) => underView(get().rows, me, sid),
    home: () => homeView(get().rows, me),
    watch,
    // One page of the events before a conversation's window (work 139).
    earlier,
    ahead,
    ...actions,
    close() {
      closed = true
      for (const stop of stops) stop()
      for (const w of watching.values()) w.stop()
      client.close()
    },
  }
}
