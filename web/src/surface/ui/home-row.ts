import { ixOf, nameOf } from '../store/views'
import { derive } from '@opencomputer/sdk/computer'
import { editLabel } from '../store/doc-change'
import { useS } from '../hooks'
import { ago } from './day-label'

// What a row on home says, whichever frame draws it (the wide layout's or the phone's).

// An example of what to ask: pressed, it is put in the box.
export const ASK =
  'border-border bg-card text-foreground hover:bg-muted focus-visible:ring-ring/50 rounded-lg border px-3 py-2.5 text-left text-sm transition-colors outline-none focus-visible:ring-3'

export const LIST = 'divide-border/50 divide-y'

// Where a row came from: its thing, then the thread in it when that is another. What a bot asks in a conversation
// is under the bot's name alone (design 028 8.1). Of another's published bot the person has the question and no row of
// the thread (design 031 2): nothing is said rather than a name it does not have.
export function usePath(threadId: string, topId: string): string {
  return useS((s) => {
    if (!s.rows.session.has(threadId)) return ''
    const title = (id: string) => nameOf(s.rows.session.get(id))
    return threadId === topId || derive.isConversation(ixOf(s.rows), threadId) ? title(topId) : `${title(topId)} › ${title(threadId)}`
  })
}

// When it was asked or written: "5m ago", then the day.
export const since = (at: string | number | null | undefined) => {
  const a = ago(at)
  return !a ? null : a === 'now' ? 'just now' : /^\d+[mhd]$/.test(a) ? `${a} ago` : a
}

export const meta = (...parts: (string | null | undefined)[]) => parts.filter(Boolean).join(' · ')

const ACCEPT: Record<string, string> = { done: 'Mark done', wrap: 'Wrap up', move: 'Move' }
const SAYS: Record<string, string> = {
  done: 'This looks finished',
  wrap: 'Ready to wrap up',
  move: 'Move this',
}
/** What is suggested. A change to a Doc goes by our name for it: its author's may not be what it does. */
export const useSuggests = (p: derive.SuggestedRow['proposal']) =>
  useS((s) => (p.type === 'edit' ? editLabel(!!s.rows.session.get(p.target)?.bot) : p.what || SAYS[p.type] || 'A suggestion'))
/** A change to a Doc is read before it is accepted: Home opens the thread that shows it. */
export const readFirst = (p: derive.SuggestedRow['proposal']) => p.type === 'edit'
export const accepts = (p: derive.SuggestedRow['proposal']) => ACCEPT[p.type] ?? 'Accept'
