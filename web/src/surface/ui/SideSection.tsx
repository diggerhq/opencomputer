import type { ReactNode } from 'react'
import { cn } from '@/lib/utils'
import { SIDE_HEAD } from './pane-classes'

/** A section of a side column. `add`: what is done with it, at the end of its label. */
export function Section(props: { title: string; count?: number; add?: ReactNode; children: ReactNode }) {
  return (
    <section className="flex flex-col" aria-label={props.title}>
      <h3 className={cn(SIDE_HEAD, props.add && 'relative')}>
        {props.title}
        {props.count ? <span className="text-muted-foreground/60 ml-1.5 tabular-nums">{props.count}</span> : null}
        {props.add}
      </h3>
      {props.children}
    </section>
  )
}
