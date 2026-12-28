import { useEffect, useEffectEvent, type ReactNode } from 'react'
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover'
import { cn } from '@/lib/utils'
import { oneLayer } from '../ui/one-layer'
import { keepFocus } from '../ui/press'

const writing = () => !!document.activeElement?.matches('textarea, [contenteditable="true"]')

// What a control of the phone's box opens (work 195): one panel as wide as the box, just over it. The
// keyboard stays up under it, so nothing moves and the writing goes on; the next letter puts the panel away.
export function BoxPanel({ open, onOpenChange, label, trigger, className, children }: {
  open: boolean
  onOpenChange: (open: boolean) => void
  label: string
  // What opens it.
  trigger: ReactNode
  className?: string
  children: ReactNode
}) {
  const close = useEffectEvent(() => onOpenChange(false))
  useEffect(() => {
    if (!open) return
    const typed = () => close()
    document.addEventListener('input', typed)
    return () => document.removeEventListener('input', typed)
  }, [open])
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      {trigger}
      {/* The text and its buttons, the nearest `relative`, not only the control: over a tall question, which leaves
          no room above the box. After the trigger, as Radix takes the
          last to mount for the anchor. */}
      <PopoverAnchor className="pointer-events-none absolute -inset-px" />
      <PopoverContent
        side="top"
        sideOffset={6}
        collisionPadding={12}
        aria-label={label}
        className={cn('flex max-h-(--radix-popover-content-available-height) w-[min(26rem,calc(100vw-1.5rem))] flex-col rounded-2xl p-1.5 select-none', className)}
        onMouseDown={keepFocus}
        // Over a dialog (search), whose scroll lock would hold it still under a finger.
        onTouchMove={(e) => e.stopPropagation()}
        onOpenAutoFocus={(e) => writing() && e.preventDefault()}
        onCloseAutoFocus={(e) => writing() && e.preventDefault()}
        onEscapeKeyDown={oneLayer}
      >
        {children}
      </PopoverContent>
    </Popover>
  )
}
