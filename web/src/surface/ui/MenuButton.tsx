import { useState, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { cn } from '@/lib/utils'
import { useIsPhone } from '../phone/context'
import { I } from './icons'
import { oneLayer } from './one-layer'
import { Tip } from './Tip'

// ---- a menu at a button (S6, S7) ----

export type MenuItem =
  | { label: string; onSelect?(): void; danger?: boolean; items?: MenuItem[]; className?: string }
  | 'sep'

/** `before`: run ahead of the item picked. */
export function MenuItems({ items, before }: { items: MenuItem[]; before?: () => void }) {
  return items.map((it, i) =>
    it === 'sep' ? (
      <DropdownMenuSeparator key={i} />
    ) : it.items ? (
      <DropdownMenuSub key={i}>
        <DropdownMenuSubTrigger className={it.className}>{it.label}</DropdownMenuSubTrigger>
        <DropdownMenuSubContent onEscapeKeyDown={oneLayer}>
          <MenuItems items={it.items} before={before} />
        </DropdownMenuSubContent>
      </DropdownMenuSub>
    ) : (
      <DropdownMenuItem
        key={i}
        variant={it.danger ? 'destructive' : 'default'}
        className={it.className}
        onSelect={() => {
          before?.()
          it.onSelect?.()
        }}
      >
        {it.label}
      </DropdownMenuItem>
    ),
  )
}

export function MenuButton({
  items,
  label = 'More',
  className,
  icon,
}: {
  items: () => MenuItem[]
  label?: string
  className?: string
  // In place of the dots: a phone's avatar (PhoneDrawer).
  icon?: ReactNode
}) {
  const phone = useIsPhone()
  const [open, setOpen] = useState(false)
  return (
    // On a phone a tap beside it only closes it.
    <DropdownMenu modal={phone} open={open} onOpenChange={setOpen}>
      <Tip label={label}>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={label}
            // Pressed at a thumb's size on a phone.
            className={cn('phone:relative phone:after:absolute phone:after:-inset-2', className)}
          >
            {icon ?? I.dots}
          </Button>
        </DropdownMenuTrigger>
      </Tip>
      <DropdownMenuContent
        align={icon ? 'start' : 'end'}
        className="min-w-52"
        onEscapeKeyDown={oneLayer}
        // An item that put the caret in a field (Find, Rename) keeps it there.
        onCloseAutoFocus={(e) => {
          if (document.activeElement?.matches('input, textarea')) e.preventDefault()
        }}
      >
        {/* Modal, it keeps the caret until it is closed: closed first, an item can put it in a field. */}
        <MenuItems items={items()} before={phone ? () => flushSync(() => setOpen(false)) : undefined} />
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
