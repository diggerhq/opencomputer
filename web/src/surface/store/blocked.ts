import { derive, type NoteRow } from '@opencomputer/sdk/computer'
import type { Rows } from './rows'
import { askLine, failureLine, homeView, ixOf, nameIn, nameOf, readLine } from './views'

/** Something said that waits on nobody. */
type Note = { threadId: string; title: string; body: string }

// What waits on the person, by row of home's Needs you (design 026 4.2): what the notification of a
// new one says, and the badge's count.
export interface Blocked {
  threadId: string
  title: string
  body: string
  askId?: string
  approval: boolean
}

export function blockedIn(rows: Rows, me: string): Map<string, Blocked> {
  const now = new Map<string, Blocked>()
  for (const r of homeView(rows, me).needsYou) {
    const s = rows.session.get(r.threadId)
    if (!s) continue
    const ask = r.kind === 'ask' ? s.asks.find((a) => a.id === r.id) : undefined
    now.set(`${r.kind}:${r.id}`, {
      threadId: r.threadId,
      title: nameIn(rows, r.threadId),
      body: r.what ?? (ask ? askLine(ask) : r.kind === 'failure' ? (failureLine(s) ?? 'Failed') : 'Needs you'),
      askId: ask?.id,
      approval: ask?.kind === 'approval',
    })
  }
  return now
}

// What a bot said to the person without their having asked (design 028 8.1), by the turn it said it in, until it is
// read: it says it in their conversation with it, and the note opens the bot's page.
export function botsSpoke(rows: Rows, me: string): Map<string, Note> {
  const out = new Map<string, Note>()
  const ix = ixOf(rows)
  for (const bot of rows.session.values()) {
    const s = derive.conversationOf(ix, bot.id, me)
    const t = s?.lastTurn
    if (!s || derive.isDone(bot) || derive.isDone(s) || t?.status !== 'completed' || t.silent || !unasked(t.cause)) continue
    if ((s.lastAgentSeq ?? 0) <= derive.readSeq(ix, me, s.id)) continue
    // Its run left a note, which is announced itself.
    if (t.cause?.startsWith('run:') && derive.unseenNotes(ix, me, s.id).length) continue
    const body = readLine(t.text)
    if (body) out.set(t.id, { threadId: bot.id, title: nameOf(bot), body })
  }
  return out
}

// An answer is a person's; `asked` and `began` are the platform's follow-ups to what a person started.
const unasked = (cause: string | undefined): boolean =>
  !!cause && cause !== 'person' && !cause.startsWith('answer:') && cause !== 'platform:asked' && cause !== 'platform:began'

// The notes schedules' runs raised that the person has not seen (design 027 4.4), by id: in a run's own
// thread, or in the schedule's while its last run was there.
export function runNotes(rows: Rows, me: string): Map<string, Note> {
  const out = new Map<string, Note>()
  const here = new Map<string, { from: string; to: string | null }[]>()
  for (const s of rows.schedule.values())
    if (s.action.type === 'turn' && s.lastRun) here.set(s.sessionId, [...(here.get(s.sessionId) ?? []), { from: s.lastRun.createdAt, to: s.lastRun.endedAt }])
  const ix = ixOf(rows)
  for (const id of ix.notes.keys()) {
    const s = rows.session.get(id)
    if (!s || s.owner.id !== me || !(s.runOf || here.has(id))) continue
    for (const n of derive.unseenNotes(ix, me, id) as NoteRow[])
      if (s.runOf || here.get(id)!.some((r) => n.createdAt >= r.from && (!r.to || n.createdAt <= r.to)))
        out.set(n.id, { threadId: id, title: nameOf(s), body: n.what })
  }
  return out
}
