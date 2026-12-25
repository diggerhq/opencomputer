import { useState } from 'react'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { useS, useSurface } from '../hooks'
import { useEdges, type Edge } from './links'
import { Tip } from './Tip'

// PROTOTYPE (work 194): beside a thread's title. A quiet mark copies the thread's link in one
// click; once the thread has links, their count opens the list of them, both ways.

const chain = (
  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden className="size-3.5">
    <path d="M6.8 9.2a2.6 2.6 0 0 0 3.7 0l2.2-2.2a2.6 2.6 0 0 0-3.7-3.7l-.8.8" />
    <path d="M9.2 6.8a2.6 2.6 0 0 0-3.7 0L3.3 9a2.6 2.6 0 0 0 3.7 3.7l.8-.8" />
  </svg>
)

const QUIET =
  'text-faint hover:text-foreground hover:bg-accent focus-visible:focus-ring flex h-6 flex-none items-center rounded-md px-1 text-xs tabular-nums outline-none'

function Rows({ label, edges, other, close }: { label: string; edges: Edge[]; other: (e: Edge) => string; close: () => void }) {
  const surface = useSurface()
  const sessions = useS((s) => s.rows.session)
  if (!edges.length) return null
  return (
    <div>
      <div className="text-faint text-meta px-2 pt-1.5 pb-0.5 font-medium">{label}</div>
      {edges.map((e, i) => (
        <button
          key={i}
          type="button"
          data-link-row
          className="hover:bg-accent focus-visible:bg-accent block w-full rounded-md px-2 py-1.5 text-left outline-none"
          onClick={() => {
            close()
            // To the other thread; a link to a place in it lands there, and one from it lands on the sentence.
            surface.openThread(other(e), { at: other(e) === e.to ? e.at : null, call: null })
          }}
        >
          <div className="truncate text-sm">{sessions.get(other(e))?.title || 'A thread'}</div>
          <div className="text-muted-foreground text-meta line-clamp-2">{e.text}</div>
        </button>
      ))}
    </div>
  )
}

export function LinkMarks({ sid }: { sid: string }) {
  const surface = useSurface()
  const [open, setOpen] = useState(false)
  const edges = useEdges()
  const out = edges.filter((e) => e.from === sid)
  const into = edges.filter((e) => e.to === sid)
  const n = out.length + into.length
  if (!surface.canLink) return null
  return (
    <span className="flex flex-none items-center">
      <Tip label="Copy a link to this thread">
        <button type="button" aria-label="Copy a link to this thread" data-copy-thread className={QUIET} onClick={() => surface.copyLink({ thread: sid })}>
          {chain}
        </button>
      </Tip>
      {n > 0 && (
        <Popover open={open} onOpenChange={setOpen}>
          <Tip label="Links from and to this thread">
            <PopoverTrigger asChild>
              <button type="button" aria-label={`${n} links`} data-links-count className={QUIET}>
                <span aria-hidden className="mr-0.5">⇄</span>
                {n}
              </button>
            </PopoverTrigger>
          </Tip>
          <PopoverContent align="start" className="max-h-[60vh] w-80 max-w-[calc(100vw-1.5rem)] overflow-y-auto p-1">
            <Rows label="Links from here" edges={out} other={(e) => e.to} close={() => setOpen(false)} />
            <Rows label="Links to here" edges={into} other={(e) => e.from} close={() => setOpen(false)} />
          </PopoverContent>
        </Popover>
      )}
    </span>
  )
}
