import { Fragment } from 'react'
import { Kbd } from '@/components/ui/kbd'
import { cn } from '@/lib/utils'

// The keys a screen's header names (design 025 5.7), drawn the same on every
// screen: letters as the list of keys writes them, a range as `1–4`. Hidden
// below 700 px, where there are no key hints.
export function KeyHints({ hints, className }: { hints: readonly (readonly [keys: readonly string[], what: string])[]; className?: string }) {
  return (
    <span className={cn('text-faint text-meta flex flex-none items-center gap-3 max-[700px]:hidden', className)}>
      {hints.map(([keys, what]) => (
        <span key={what} className="flex items-center gap-1">
          {keys.map((k, i) => (
            <Fragment key={k}>
              {k === '–' ? <span aria-hidden>–</span> : <Kbd>{k}</Kbd>}
              {i === keys.length - 1 ? ' ' : null}
            </Fragment>
          ))}
          {what}
        </span>
      ))}
    </span>
  )
}
