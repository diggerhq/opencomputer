import { useState } from 'react'
import { cn } from '@/lib/utils'
import { useList } from '../hooks'
import type { ThreadView } from '../store/views'
import { ThreadLine } from './PhoneHome'
import { Screen, TabBar } from './kit'

// Every open thread, as a chat app lists its conversations (work 195): latest first, unread in bold,
// one line on where each stands. Threads under a bigger one roll up into it.

type Filter = 'all' | 'needs' | 'working' | 'unread'

const LABEL: Record<Filter, string> = { all: 'All', needs: 'Needs you', working: 'Working', unread: 'Unread' }
const PASS: Record<Filter, (t: ThreadView) => boolean> = {
  all: () => true,
  needs: (t) => t.mark === 'needs' || t.mark === 'failed' || t.under.includes('need'),
  working: (t) => t.mark === 'working' || t.under.includes('working'),
  unread: (t) => t.unread,
}

export function PhoneThreads({ me }: { me?: React.ReactNode }) {
  const list = useList()
  const [filter, setFilter] = useState<Filter>('all')
  const all = [...list.things, ...list.loose, ...list.earlier].sort((a, b) => b.session.lastActiveAt.localeCompare(a.session.lastActiveAt))
  const counts = Object.fromEntries((Object.keys(PASS) as Filter[]).map((f) => [f, all.filter(PASS[f]).length])) as Record<Filter, number>
  const shown = all.filter(PASS[filter])
  return (
    <Screen scrollKey={`threads:${filter}`} bar={<TabBar title="Threads" right={me} />} className="pb-28">
      <div className="flex gap-1.5 overflow-x-auto px-4 pt-1 pb-2 [scrollbar-width:none]">
        {(Object.keys(PASS) as Filter[])
          .filter((f) => f === 'all' || counts[f] > 0 || f === filter)
          .map((f) => (
            <button
              key={f}
              type="button"
              aria-pressed={filter === f}
              onClick={() => setFilter(f)}
              className={cn(
                'h-8 flex-none rounded-full px-3 text-[0.8125rem] font-medium transition-colors',
                filter === f ? 'bg-primary text-primary-foreground' : 'bg-pressed text-foreground',
              )}
            >
              {LABEL[f]}
              {f !== 'all' && <span className="ml-1 tabular-nums opacity-60">{counts[f]}</span>}
            </button>
          ))}
      </div>
      {shown.length ? (
        <ul>
          {shown.map((t) => (
            <ThreadLine key={t.id} t={t} line={t.thing ? [t.line, t.under].filter(Boolean).join(' · ') : undefined} />
          ))}
        </ul>
      ) : (
        <p className="text-muted-foreground px-6 pt-12 text-center text-sm">{filter === 'all' ? 'No threads yet.' : 'None right now.'}</p>
      )}
    </Screen>
  )
}
