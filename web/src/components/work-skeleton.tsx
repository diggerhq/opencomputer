import { cn } from '@/lib/utils'

// First paint of the app, and the work surface while its host is still
// coming up. Same geometry as the work shell: thread column, new thread,
// start a track, composer. No old navigation and no spinner, so the real
// page can replace it without a jump.
export function WorkSkeleton() {
  return (
    <div
      className="surface bg-background text-foreground fixed inset-0 flex h-dvh flex-col overflow-hidden text-sm antialiased"
      data-slot="work-skeleton"
      role="status"
      aria-live="polite"
      aria-busy="true"
      aria-label="Loading work"
    >
      <div className="hidden h-14 shrink-0 items-center border-b px-2 max-[700px]:flex">
        <Circle />
      </div>
      <div className="flex min-h-0 flex-1 max-[700px]:flex-col">
        <aside className="bg-sidebar flex w-68 flex-none flex-col border-r max-[700px]:max-h-[42%] max-[700px]:min-h-0 max-[700px]:w-full max-[700px]:flex-1 max-[700px]:border-r-0 max-[700px]:border-b">
          <div className="h-12 shrink-0" />
          <Action label="New" hint="N" />
          <Action label="Start a track" />
          <div className="flex flex-1 flex-col gap-2 overflow-hidden px-4 pt-3">
            {[72, 54, 64, 48, 58].map((width) => (
              <div
                key={width}
                className="bg-muted h-4 animate-pulse rounded-md"
                style={{ width: `${width}%` }}
              />
            ))}
          </div>
          <div className="flex items-center border-t px-2 py-2 max-[700px]:hidden">
            <Circle />
          </div>
        </aside>
        <main className="relative flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center px-10 pb-[12vh] max-[700px]:justify-start max-[700px]:overflow-y-auto max-[700px]:px-4 max-[700px]:pt-6 max-[700px]:pb-8">
          <h2 className="mb-4 text-xl font-semibold tracking-tight">
            What do you want done?
          </h2>
          <div
            className={cn(
              'border-border bg-card h-24 w-full max-w-150 rounded-lg border',
            )}
          />
        </main>
      </div>
    </div>
  )
}

function Circle() {
  return (
    <span className="bg-pressed size-11 shrink-0 rounded-full" aria-hidden />
  )
}

function Action({ label, hint }: { label: string; hint?: string }) {
  return (
    <div className="text-muted-foreground mx-2 mb-0.5 flex min-h-11 items-center gap-2 px-2">
      <span className="bg-muted size-4 shrink-0 rounded-sm" aria-hidden />
      <span>{label}</span>
      {hint ? <span className="ml-auto text-xs">{hint}</span> : null}
    </div>
  )
}
