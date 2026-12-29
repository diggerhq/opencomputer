import type { ReactNode } from 'react'

/** Stands where the box does, for one who can read a chat and not write in it. */
export function NoBox({
  title,
  end,
  children,
}: {
  title: ReactNode
  end?: ReactNode
  children?: ReactNode
}) {
  return (
    <div
      data-no-box
      className="phone:mx-0 phone:mb-0 mx-[max(1rem,calc(50%-22.5rem))] mb-3 flex items-center gap-3 rounded-lg border px-4 py-3"
    >
      <div className="min-w-0 flex-1">
        <p className="text-reading">{title}</p>
        {children ? (
          <p className="text-muted-foreground text-meta mt-1 text-pretty">
            {children}
          </p>
        ) : null}
      </div>
      {end}
    </div>
  )
}
