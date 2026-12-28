import { useRef, type ReactNode } from 'react'
import { cn } from '@/lib/utils'
import { useFootSize } from './viewport'

// The foot of every phone screen (work 195), where the thumb is. It has no edge: with `fade` what is above
// fades out under it; a conversation fades by itself, over what waits there. It never outgrows the screen under
// the head: what stands over the text gives way, so the text and Send stay above the keyboard.
export function Foot({ fade, children }: { fade?: boolean; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  useFootSize(ref)
  return (
    <div
      ref={ref}
      data-foot=""
      className={cn(
        'relative z-10 flex max-h-[calc(100%-3rem)] flex-none flex-col px-3 pt-1 pb-[max(0.75rem,env(safe-area-inset-bottom))] in-data-[keyboard]:pb-2',
        fade && 'before:from-background before:pointer-events-none before:absolute before:inset-x-0 before:bottom-full before:h-6 before:bg-linear-to-t before:to-transparent',
      )}
    >
      {children}
    </div>
  )
}
