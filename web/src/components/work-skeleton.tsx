import { useState, type CSSProperties } from 'react'
import type { Wait } from '@/lib/page-load'
import { WaitMark } from './page-marks'

// First paint of the app, and the work surface while its host is still
// coming up. The bars sit where the real list, thread header, messages, live
// line, and composer sit, so the page can replace them without a jump.

const ROWS = [
  { title: '78%', meta: '34%' },
  { title: '52%', meta: '26%' },
  { title: '88%', meta: '42%' },
  { title: '61%', meta: '22%' },
  { title: '74%', meta: '38%' },
  { title: '46%', meta: '30%' },
  { title: '82%', meta: '24%' },
]

// One wait is often several skeletons in a row, the first of them in the HTML
// itself (scripts/first-paint.ts). Each goes on from the one it replaces, so the bars
// neither leave nor start over between them.
function timing() {
  if (typeof document === 'undefined') return { since: 0, waited: 0 }
  const now = performance.now()
  const up = document.querySelector<HTMLElement>('[data-slot="work-skeleton"]')
  const since = Number(up?.dataset.since ?? now)
  return { since, waited: Math.round(now - since) }
}

export function WorkSkeleton({ wait }: { wait: Wait }) {
  const [{ since, waited }] = useState(timing)
  return (
    <div
      className="surface bg-background text-foreground fixed inset-0 flex h-dvh flex-col overflow-hidden text-sm antialiased"
      data-slot="work-skeleton"
      data-since={since}
      style={{ '--waited': `${-waited}ms` } as CSSProperties}
      role="status"
      aria-live="polite"
      aria-busy="true"
      aria-label="Loading work"
    >
      <WaitMark on={wait} />
      <div className="hidden h-14 shrink-0 items-center border-b px-2 max-[700px]:flex">
        <Circle />
      </div>
      <div className="flex min-h-0 flex-1 max-[700px]:flex-col">
        <aside className="bg-sidebar flex w-68 flex-none flex-col border-r max-[700px]:w-full max-[700px]:shrink-0 max-[700px]:border-r-0 max-[700px]:border-b">
          <div className="h-12 shrink-0 max-[700px]:hidden" />
          <div className="bg-background text-muted-foreground mx-2 mb-2 flex h-9 shrink-0 rounded-lg border max-[700px]:mt-2 max-[700px]:h-11">
            <Action label="Home" className="flex-1 border-r [&>:first-child]:size-4" />
            <Action label="New" />
          </div>
          <div className="flex flex-col gap-1 px-2 pt-2 pb-2">
            {ROWS.map((row) => (
              <div
                key={row.title}
                className="flex items-start gap-2 px-2 py-1.5"
              >
                <span
                  data-placeholder
                  className="bg-foreground/20 mt-1 size-[7px] shrink-0 rounded-full"
                  aria-hidden
                />
                <span className="flex min-w-0 flex-1 flex-col gap-1.5">
                  <Bar className="h-2.5" style={{ width: row.title }} />
                  <Bar className="h-2 opacity-80" style={{ width: row.meta }} />
                </span>
              </div>
            ))}
          </div>
          <div className="flex-1 max-[700px]:hidden" />
          <div className="flex items-center border-t px-2 py-2 max-[700px]:hidden">
            <Circle />
          </div>
        </aside>
        <main className="flex min-h-0 min-w-0 flex-1 flex-col">
          <div className="flex h-12 shrink-0 items-center gap-3 border-b px-4">
            <Bar className="h-3.5 w-[38%]" />
            <span className="flex-1" />
            <Bar className="size-6 rounded-md" />
          </div>
          <div className="flex shrink-0 items-center gap-2 border-b px-4 py-2">
            <Bar className="h-7 w-16 rounded-md" />
            <Bar className="h-7 w-12 rounded-md" />
            <Bar className="h-7 w-20 rounded-md" />
            <Bar className="h-7 w-24 rounded-md" />
          </div>
          <div className="mx-[max(1rem,calc(50%-22.5rem))] flex min-h-0 flex-1 flex-col gap-5 overflow-hidden py-5">
            <UserBlock width="62%" lines={['70%', '40%']} />
            <AgentBlock lines={['96%', '88%', '54%']} tool="36%" />
            <UserBlock width="44%" lines={['80%']} />
            <AgentBlock lines={['92%', '64%']} tool="28%" />
          </div>
          <div className="mx-[max(1rem,calc(50%-22.5rem))] flex h-11 shrink-0 items-center gap-2 px-1">
            <span
              data-placeholder
              className="bg-foreground/25 size-[7px] shrink-0 rounded-full"
              aria-hidden
            />
            <Bar className="h-3 w-40 max-w-[55%]" />
            <Bar className="ml-auto h-3 w-8" />
          </div>
          <div className="mx-[max(1rem,calc(50%-22.5rem))] mb-[max(1rem,env(safe-area-inset-bottom))] shrink-0">
            <div className="border-border bg-card h-24 w-full rounded-lg border" />
          </div>
        </main>
      </div>
    </div>
  )
}

function Circle() {
  return (
    <span
      data-placeholder
      className="bg-pressed size-11 shrink-0 rounded-full"
      aria-hidden
    />
  )
}

function Action({ label, className = '' }: { label: string; className?: string }) {
  return (
    <div className={`flex items-center gap-2 px-3 ${className}`}>
      <span className="oc-shimmer size-3.5 shrink-0 rounded-sm" aria-hidden />
      <span>{label}</span>
    </div>
  )
}

function Bar({
  className = '',
  style,
}: {
  className?: string
  style?: { width: string }
}) {
  return (
    <span
      className={`oc-shimmer block max-w-full rounded-sm motion-reduce:animate-none ${className}`}
      style={style}
      aria-hidden
    />
  )
}

function UserBlock({ width, lines }: { width: string; lines: string[] }) {
  return (
    <div
      data-placeholder
      className="bg-foreground/6 max-w-full rounded-lg px-3.5 py-2.5"
      style={{ width }}
    >
      <div className="flex flex-col gap-2">
        {lines.map((line) => (
          <Bar key={line} className="h-3" style={{ width: line }} />
        ))}
      </div>
    </div>
  )
}

function AgentBlock({ lines, tool }: { lines: string[]; tool: string }) {
  return (
    <div className="flex max-w-full flex-col gap-2">
      {lines.map((line) => (
        <Bar key={line} className="h-3" style={{ width: line }} />
      ))}
      <div className="mt-0.5 flex items-center gap-2">
        <span
          data-placeholder
          className="bg-foreground/20 size-[7px] shrink-0 rounded-full"
          aria-hidden
        />
        <Bar className="h-2.5" style={{ width: tool }} />
      </div>
    </div>
  )
}
