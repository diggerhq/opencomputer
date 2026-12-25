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
import { I } from './icons'
import { oneLayer } from './one-layer'
import { Tip } from './Tip'

// ---- a menu at a button (S6, S7) ----

// A row under a thumb on a phone (work 195).
const ROW = 'max-[700px]:text-reading'

export type MenuItem =
  | { label: string; onSelect?(): void; danger?: boolean; items?: MenuItem[]; className?: string }
  | 'sep'

export function MenuButton({
  items,
  label = 'More',
  className,
}: {
  items: () => MenuItem[]
  label?: string
  className?: string
}) {
  const render = (list: MenuItem[]) =>
    list.map((it, i) =>
      it === 'sep' ? (
        <DropdownMenuSeparator key={i} />
      ) : it.items ? (
        <DropdownMenuSub key={i}>
          <DropdownMenuSubTrigger className={cn(ROW, it.className)}>{it.label}</DropdownMenuSubTrigger>
          <DropdownMenuSubContent onEscapeKeyDown={oneLayer}>
            {render(it.items)}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      ) : (
        <DropdownMenuItem
          key={i}
          variant={it.danger ? 'destructive' : 'default'}
          className={cn(ROW, it.className)}
          onSelect={() => it.onSelect?.()}
        >
          {it.label}
        </DropdownMenuItem>
      ),
    )
  return (
    <DropdownMenu modal={false}>
      <Tip label={label}>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={label}
            // Pressed at a thumb's size on a phone.
            className={cn('text-muted-foreground max-[700px]:relative max-[700px]:after:absolute max-[700px]:after:-inset-2', className)}
          >
            {I.dots}
          </Button>
        </DropdownMenuTrigger>
      </Tip>
      <DropdownMenuContent
        align="end"
        className="min-w-52"
        onEscapeKeyDown={oneLayer}
      >
        {render(items())}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
