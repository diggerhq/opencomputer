import { cn } from '@/lib/utils'

// In a tooltip or a button, which is already a box, a key is only its letters.
function Kbd({ className, ...props }: React.ComponentProps<'kbd'>) {
  return (
    <kbd
      data-slot="kbd"
      className={cn(
        "bg-muted text-muted-foreground pointer-events-none inline-flex h-5 w-fit min-w-5 items-center justify-center gap-1 rounded-sm px-1 font-sans text-xs font-medium shadow-[inset_0_-1px_0_var(--border)] select-none in-data-[slot=tooltip-content]:min-w-0 in-data-[slot=tooltip-content]:bg-transparent in-data-[slot=tooltip-content]:px-0 in-data-[slot=tooltip-content]:text-inherit in-data-[slot=tooltip-content]:opacity-60 in-data-[slot=tooltip-content]:shadow-none in-data-[slot=button]:min-w-0 in-data-[slot=button]:bg-transparent in-data-[slot=button]:px-0 in-data-[slot=button]:font-normal in-data-[slot=button]:text-inherit in-data-[slot=button]:opacity-55 in-data-[slot=button]:shadow-none [&_svg:not([class*='size-'])]:size-3",
        className,
      )}
      {...props}
    />
  )
}

function KbdGroup({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <kbd
      data-slot="kbd-group"
      className={cn('inline-flex items-center gap-1', className)}
      {...props}
    />
  )
}

export { Kbd, KbdGroup }
