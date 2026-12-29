import type { ReactNode } from 'react'
import { Panel } from '@/components/panel'

/** One service: its mark, what it does here, and its actions; rows below. */
export function ServiceCard({
  icon,
  title,
  summary,
  actions,
  children,
}: {
  icon: ReactNode
  title: string
  summary: ReactNode
  actions?: ReactNode
  children?: ReactNode
}) {
  return (
    <Panel>
      <section aria-label={title}>
        {/* Where the actions leave the title no room, they go under it. */}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-3 px-5 py-4">
          <div className="flex min-w-0 flex-1 basis-56 items-center gap-4">
            <div className="bg-muted text-foreground flex size-9 shrink-0 items-center justify-center rounded-md">
              {icon}
            </div>
            <div className="min-w-0 flex-1">
              <h2 className="text-sm font-semibold">{title}</h2>
              <div className="text-muted-foreground wide:truncate mt-0.5 text-sm">
                {summary}
              </div>
            </div>
          </div>
          {actions ? (
            <div className="ml-auto flex shrink-0 items-center gap-1">
              {actions}
            </div>
          ) : null}
        </div>
        {children ? <div className="border-t">{children}</div> : null}
      </section>
    </Panel>
  )
}

export function ServiceRow({
  title,
  detail,
  trailing,
}: {
  title: ReactNode
  detail?: ReactNode
  trailing?: ReactNode
}) {
  return (
    <div className="flex min-h-12 items-center gap-3 py-2.5 pr-3 pl-18">
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium">{title}</p>
        {detail ? (
          <p className="text-muted-foreground truncate text-xs">{detail}</p>
        ) : null}
      </div>
      {trailing ? (
        <div className="flex shrink-0 items-center gap-1">{trailing}</div>
      ) : null}
    </div>
  )
}
