import { derive, type ResultRow, type ScheduleRow } from '@opencomputer/sdk/computer'
import type { Rows } from '../store/rows'
import { ixOf, nameOf, schedulesOf, type ThreadView } from '../store/views'

// What the column holds for a page, or null when it has nothing and is not drawn.
export interface SideOf {
  needs: derive.NeedsYouRow[]
  // `visible`: whether this page shows it, which its arrangement says; else it is behind "Show all".
  made: { result: ResultRow; from: string | null; visible: boolean }[]
  doc: boolean
  under: boolean
  schedules: readonly ScheduleRow[]
  // The page's own live device, shown when there is nothing else to show.
  device: ResultRow | null
}

export function sideOf(rows: Rows, thread: ThreadView, device: ResultRow | null, me: string): SideOf | null {
  const ix = ixOf(rows)
  const below = derive.descendantsOf(ix, thread.id).filter((t) => !derive.isDone(t))
  // What a bot's conversation raises or makes is its holder's (design 028 8.1), here as on Home: another member's is not listed.
  const shown = below.filter((t) => !derive.isConversation(ix, t.id) || derive.holderOf(ix, t) === me)
  const needs = [thread.id, ...shown.map((t) => t.id)].flatMap(
    (id) => derive.needsYouRows(ix, id),
    // What a published bot asks to be let use is marked in what it can use, and asked above the box.
  ).filter((n) => !rows.need.get(n.id)?.proposal)
  // The thread the page's chat is: on a bot's page, the reader's conversation.
  const chat = derive.conversationOf(ix, thread.id, me)?.id ?? thread.id
  const visible = (r: ResultRow) => rows.arrangement.get(`${thread.id}:${r.id}`)?.visible ?? true
  const made = [
    ...thread.results.map((result) => ({ result, from: null })),
    ...shown.flatMap((t) =>
      [...rows.result.values()]
        .filter((r) => r.sessionId === t.id && r.type !== 'device')
        // The reader's own conversation with a bot is the page's chat: what it made is listed as the bot's.
        .map((result) => ({ result, from: t.id === chat ? null : nameOf(rows.session.get(t.id)) })),
    ),
  ].map((m) => ({ ...m, visible: visible(m.result) }))
  // The threads the column lists: a bot's conversations are not among them.
  const listed = derive.threadsUnder(ix, thread.id)
  const under = listed.open.length + listed.finished.length + listed.done.length > 0
  // A thing's Doc: one written, or room to write one on a top-level thread with threads under it. A bot starts from its own.
  const doc = thread.bot || rows.doc.has(thread.id) || (!thread.parent && (thread.thing || under))
  // The needs of the page's own chat are in front of the reader; the column lists them only beside others.
  // So are a bot's own questions, which are asked above the box of its page.
  const others = needs.some((n) => n.threadId !== chat && !(n.threadId === thread.id && n.kind === 'need'))
  const schedules = schedulesOf(rows, thread.id)
  if (!others && !made.length && !doc && !under && !schedules.length && !device) return null
  return { needs: others ? needs : [], made, doc, under, schedules, device }
}

// More files than this fold into one "12 files" row: screenshots along the way must not bury a pull request.
const FILES_SHOWN = 3

/** Made, as the column lists it: everything that is not a file first, then the files, folded when they are many. */
export function foldMade(made: SideOf['made']): { kept: SideOf['made']; folded: SideOf['made'] } {
  const files = made.filter((m) => m.result.type === 'file')
  const rest = made.filter((m) => m.result.type !== 'file')
  return files.length > FILES_SHOWN ? { kept: rest, folded: files } : { kept: [...rest, ...files], folded: [] }
}

/** The side column's title over its sections. */
export const sideTitle = (thread: ThreadView) => (thread.bot ? 'In this bot' : thread.thing ? 'In this thing' : 'In this thread')
