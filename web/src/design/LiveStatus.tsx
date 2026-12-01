import { useEffect, useState } from 'react'

// PROTOTYPE. One line under the open thread while a turn runs.
// `?live=reading|tests|thinking` pins a step. `?live=1` cycles them.
// The clock is seeded so a still shows a real elapsed time; it keeps ticking.

const LINE: Record<string, string> = {
  reading: 'Reading .github/workflows/ci.yml',
  tests: 'Running tests',
  thinking: 'Thinking',
}
const SEED: Record<string, number> = {
  reading: 14,
  tests: 47,
  thinking: 2,
  '1': 8,
}
const CYCLE = [
  'Thinking',
  'Reading .github/workflows/ci.yml',
  'Running tests',
]

export function LiveStatus({ mode }: { mode: string }) {
  const cycle = mode === '1'
  const [step, setStep] = useState(0)
  const [elapsed, setElapsed] = useState(SEED[mode] ?? 8)
  useEffect(() => {
    if (!cycle) return
    const id = window.setInterval(() => setStep((n) => (n + 1) % CYCLE.length), 2200)
    return () => window.clearInterval(id)
  }, [cycle])
  useEffect(() => {
    const id = window.setInterval(() => setElapsed((n) => n + 1), 1000)
    return () => window.clearInterval(id)
  }, [])
  const label = cycle ? CYCLE[step] : (LINE[mode] ?? 'Thinking')
  const clock = `${Math.floor(elapsed / 60)}:${String(elapsed % 60).padStart(2, '0')}`
  return (
    <div
      role="status"
      aria-live="polite"
      data-prototype="live-status"
      className="mx-[max(1rem,calc(50%-22.5rem))] mb-1 flex h-7 items-center gap-2.5 px-1"
    >
      <span className="oc-live-mark" aria-hidden />
      <span
        key={label}
        className="oc-live-text text-muted-foreground text-meta min-w-0 flex-1 truncate"
      >
        {label}
      </span>
      <span className="text-faint text-meta tabular-nums">{clock}</span>
    </div>
  )
}
