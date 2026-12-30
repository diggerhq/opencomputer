import type { ReactNode } from 'react'

/** What a page is, at its head. */
export function PageTitle({ children }: { children: ReactNode }) {
  return (
    <h1 className="text-foreground text-xl font-semibold tracking-tight">
      {children}
    </h1>
  )
}
