import type { ReactNode } from 'react'
import { Skeleton } from '@/components/ui/skeleton'
import { Monogram } from '../Monogram'

// The page of a bot beside its chat, laid out as the app's own Settings.

export function BotPage({
  name,
  summary,
  maker,
  children,
}: {
  name: string
  summary?: ReactNode
  /** Whose it is, to others. */
  maker?: string
  children: ReactNode
}) {
  return (
    <div className="min-h-0 flex-1 overflow-y-auto" data-bot-page>
      <div className="phone:px-4 phone:pt-4 phone:pb-[max(4rem,env(safe-area-inset-bottom))] mx-auto w-full max-w-[768px] px-6 pt-8 pb-16">
        <div className="mb-8 flex gap-3">
          <Monogram name={name} className="size-10 text-base" />
          <div className="flex min-w-0 flex-1 flex-col justify-center">
            <h2
              className="truncate text-xl font-semibold tracking-tight"
              title={name}
            >
              {name}
            </h2>
            {summary ? (
              <div className="text-muted-foreground line-clamp-2 text-sm">
                {summary}
              </div>
            ) : null}
            {maker ? (
              <p className="text-muted-foreground truncate text-sm">
                by {maker}
              </p>
            ) : null}
          </div>
        </div>
        <div className="space-y-10">{children}</div>
      </div>
    </div>
  )
}

/** A value of one line: its dot when it waits, what it says, and quieter, what more there is to say. */
export function Value({
  lead,
  children,
  under,
}: {
  lead?: ReactNode
  children: ReactNode
  under?: ReactNode
}) {
  return (
    <>
      <span className="flex min-w-0 items-center gap-2">
        {lead}
        <span className="phone:line-clamp-2 phone:whitespace-normal min-w-0 truncate">
          {children}
        </span>
      </span>
      {under ? (
        <span className="text-muted-foreground text-meta mt-0.5 block text-pretty">
          {under}
        </span>
      ) : null}
    </>
  )
}

/** As high as the row's action will be, so nothing moves when both arrive. */
export const ValueSkeleton = () => (
  <span className="flex h-7 items-center">
    <Skeleton className="h-3.5 w-48 max-w-full" />
  </span>
)

/** What a change came to, under the row it was made on. */
export const Said = ({
  failed,
  children,
}: {
  failed: boolean
  children: ReactNode
}) => (
  <p
    role={failed ? 'alert' : 'status'}
    className={`text-meta px-5 py-3 text-pretty ${failed ? 'text-destructive' : 'text-muted-foreground'}`}
  >
    {children}
  </p>
)
