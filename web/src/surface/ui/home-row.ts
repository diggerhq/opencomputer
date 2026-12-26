import { derive } from '@opencomputer/sdk/computer'
import { useS } from '../hooks'
import { ago } from './day-label'

// What a row on home says, whichever frame draws it (the wide layout's or the phone's).

export const LIST = 'divide-border/50 divide-y'

// Where a row came from: its thing, then the thread in it when that is another.
export function usePath(threadId: string, topId: string): string {
  return useS((s) => {
    const title = (id: string) => s.rows.session.get(id)?.title || 'New thread'
    return threadId === topId ? title(topId) : `${title(topId)} › ${title(threadId)}`
  })
}

// When it was asked or written: "5m ago", then the day.
export const since = (at: string | number | null | undefined) => {
  const a = ago(at)
  return !a ? null : a === 'now' ? 'just now' : /^\d+[mhd]$/.test(a) ? `${a} ago` : a
}

export const meta = (...parts: (string | null | undefined)[]) => parts.filter(Boolean).join(' · ')

const ACCEPT: Record<string, string> = { done: 'Mark done', wrap: 'Wrap up', move: 'Move', edit: 'Apply' }
const SAYS: Record<string, string> = {
  done: 'This looks finished',
  wrap: 'Ready to wrap up',
  move: 'Move this',
  edit: 'A change to this',
}
export const suggests = (p: derive.SuggestedRow['proposal']) => p.what || SAYS[p.type] || 'A suggestion'
export const accepts = (p: derive.SuggestedRow['proposal']) => ACCEPT[p.type] ?? 'Accept'
