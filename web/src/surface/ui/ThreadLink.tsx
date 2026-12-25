import type { ReactElement } from 'react'
import { useSurface, useThread } from '../hooks'
import { I } from './icons'
import { Mk } from './Mark'

// A thread's address in a message (work 194), drawn as that thread: its name as it is now, with its
// state. It opens here; one the reader does not have stays the plain link.
export function ThreadLink({ id, at, q, plain }: { id: string; at?: number | null; q?: string | null; plain: ReactElement }) {
  const surface = useSurface()
  const t = useThread(id)
  if (!t) return plain
  return (
    <a
      href={surface.linkOf({ thread: id, at: at ?? null, q: q ?? null }) ?? '#'}
      data-thread-link={id}
      className="decoration-foreground/30 hover:decoration-foreground cursor-pointer underline underline-offset-[3px]"
      onClick={(e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey) return
        e.preventDefault()
        surface.openThread(id, { at: at ?? null, call: null, q })
      }}
    >
      {t.done ? (
        <span className="text-muted-foreground mr-1 inline-flex align-[-2px] [&_svg]:size-3">{I.check}</span>
      ) : (
        t.mark && <Mk mark={t.mark} small className="mr-1.5 align-[1px]" />
      )}
      {t.title}
    </a>
  )
}
