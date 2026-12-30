import type { ReactNode } from 'react'

/** The head of a page in home's place (Bots, Scheduled): what it is, how many, and the one thing to do there. */
export function PlaceHead({ title, n = 0, children }: { title: string; n?: number; children?: ReactNode }) {
  return (
    <div className="flex min-h-8 items-center justify-between gap-3 px-3.5">
      <h1 className="text-xl font-semibold tracking-tight">
        {title}
        {n > 0 && <span className="text-faint ml-2 text-sm font-normal tracking-normal tabular-nums">{n}</span>}
      </h1>
      {children}
    </div>
  )
}
