import { Skeleton } from '@/components/ui/skeleton'

/** Rows to tick, before they are read: as tall as the rows that come. The usual fill is all but a dialog’s own in the dark. */
export const RowsLoading = () => (
  <div role="status" aria-label="Loading">
    {['w-32', 'w-44'].map((w) => (
      <div
        key={w}
        className="phone:min-h-12 flex min-h-9 items-center gap-3 px-2"
      >
        <Skeleton className="bg-foreground/10 size-4" />
        <Skeleton className={`bg-foreground/10 h-3.5 ${w}`} />
      </div>
    ))}
  </div>
)
