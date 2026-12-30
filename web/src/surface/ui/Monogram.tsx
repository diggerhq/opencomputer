import { cn } from '@/lib/utils'

/** A bot, drawn as its name's first letter in a rounded square: people are circles, bots are squares (design 033 3). */
export function Monogram({ name, className }: { name: string; className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={cn('bg-muted text-muted-foreground grid size-8 flex-none place-items-center rounded-lg text-sm font-medium select-none', className)}
    >
      {[...name.trim()][0]?.toUpperCase()}
    </span>
  )
}
