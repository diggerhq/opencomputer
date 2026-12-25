import { useRef, type ReactNode } from 'react'
import { useFootSize } from './viewport'

// The foot of every phone screen (work 195), where the thumb is. It has no edge: what is above fades out under it.
export function Foot({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  useFootSize(ref)
  return (
    <div
      ref={ref}
      data-foot=""
      className="before:from-background relative z-10 flex flex-none flex-col px-3 pt-1 pb-[max(0.75rem,env(safe-area-inset-bottom))] before:pointer-events-none before:absolute before:inset-x-0 before:bottom-full before:h-6 before:bg-linear-to-t before:to-transparent in-data-[keyboard]:pb-2"
    >
      {children}
    </div>
  )
}
