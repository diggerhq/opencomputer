import type { ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

// The app's button, a little taller, with a 44 px target around it. A label can be a sentence: it wraps.
export function Act(props: { children: ReactNode; onClick: () => void; variant?: 'default' | 'outline' | 'ghost'; pick?: boolean }) {
  const { variant = 'outline' } = props
  return (
    <Button
      variant={variant}
      className={cn(
        'relative h-auto min-h-9 max-w-full px-3 py-1.5 text-left whitespace-normal after:absolute after:-inset-x-1 after:-inset-y-1',
        variant === 'ghost' && 'text-muted-foreground',
        props.pick && 'border-foreground/40 dark:border-foreground/40',
      )}
      onClick={props.onClick}
    >
      {props.children}
    </Button>
  )
}
