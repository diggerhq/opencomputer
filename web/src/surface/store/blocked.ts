import type { Rows } from './rows'
import { askLine, failureLine, homeView } from './views'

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
      title: s.title || 'New thread',
      body: r.what ?? (ask ? askLine(ask) : r.kind === 'failure' ? (failureLine(s) ?? 'Failed') : 'Needs you'),
      askId: ask?.id,
      approval: ask?.kind === 'approval',
    })
  }
  return now
}
