import { useState } from 'react'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { useS, useSurface } from '../hooks'
import { useEdges, type Edge } from './links'
import { I } from './icons'
import { Hint } from './point'
import { Tip } from './Tip'

// PROTOTYPE (work 194): beside a thread's title. A quiet mark copies the thread's link in one
// click; once the thread has links, their count opens the list of them, both ways.

const QUIET =
  'text-faint hover:text-foreground hover:bg-accent focus-visible:focus-ring flex h-6 flex-none items-center rounded-md px-1 text-xs tabular-nums outline-none'

function Rows({ label, edges, other, close, into }: { label: string; edges: Edge[]; other: (e: Edge) => string; close: () => void; into?: boolean }) {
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
            // A link from here opens the other thread at the place; one to here shows the place in this thread.
            // A link to the thread as a whole has no place here to show: it opens where it was written.
            if (into && e.at === null) surface.openThread(e.from, { at: e.fromAt, call: null })
            else surface.openThread(e.to, { at: e.at, call: null, q: e.q })
          }}
        >
          <div className="truncate text-sm">{sessions.get(other(e))?.title || 'A thread'}</div>
          <div className="text-muted-foreground text-meta line-clamp-2">{e.text}</div>
          {into && e.q && (
            <div className="text-meta mt-1 line-clamp-2 border-l-2 border-[rgb(234_179_8/0.6)] pl-2">{e.q}</div>
          )}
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
      <Hint label="Copy link to this thread" k="⌘⇧L" side="bottom">
        <button type="button" aria-label="Copy link to this thread" data-copy-thread className={`${QUIET} [&_svg]:size-3.5`} onClick={() => surface.copyLink({ thread: sid })}>
          {I.link}
        </button>
      </Hint>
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
            <Rows label="Links to here" edges={into} other={(e) => e.from} close={() => setOpen(false)} into />
          </PopoverContent>
        </Popover>
      )}
    </span>
  )
}
