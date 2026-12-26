import type { ReactNode } from 'react'

export function Section({
  title,
  children,
}: {
  title: string
  children: ReactNode
}) {
  return (
    <section className="grid gap-x-10 gap-y-4 py-8 md:grid-cols-[7rem_minmax(0,1fr)]">
      <h2 className="text-sm font-medium">{title}</h2>
      <div className="min-w-0 space-y-3">{children}</div>
    </section>
  )
}

export function Line({
  label,
  note,
  children,
}: {
  label: string
  note?: string
  children: ReactNode
}) {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
      <code className="text-muted-foreground w-24 flex-none text-xs">
        {label}
      </code>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        {children}
      </div>
      {note && <span className="text-muted-foreground text-meta">{note}</span>}
    </div>
  )
}
