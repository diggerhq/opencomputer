import { useState, type KeyboardEvent } from 'react'
import { Button } from '@/components/ui/button'
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from '@/components/ui/command'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { cn } from '@/lib/utils'
import { useSurface } from '../hooks'
import type { ThreadView } from '../store/views'
import { I } from './icons'
import { Mk } from './Mark'
import { oneLayer } from './one-layer'

// Where what is typed in a conversation goes (work 181): this thread unless said otherwise.
export type To = { kind: 'new'; under: boolean } | { kind: 'thread'; id: string; title: string }

const keep = (e: KeyboardEvent) => e.stopPropagation()

export function ToPicker({
  thread,
  value,
  onChange,
  onPicked,
  canNest,
  correcting,
}: {
  thread: ThreadView
  // Null: this thread.
  value: To | null
  onChange: (to: To | null) => void
  onPicked: () => void
  // A thread may go under this one (the depth allows it).
  canNest: boolean
  // Set on a receipt: the button reads Not that, and nothing is ticked.
  correcting?: boolean
}) {
  const surface = useSurface()
  const [open, setOpen] = useState(false)
  const pick = (to: To | null) => {
    onChange(to)
    setOpen(false)
  }
  const label = !value ? 'This thread' : value.kind === 'thread' ? value.title : value.under ? 'New thread under this' : 'New thread'
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          aria-label={correcting ? 'Not that' : `To: ${label}`}
          onKeyDown={keep}
          className={cn('h-7 max-w-56 min-w-0 gap-1 px-2 text-xs font-normal', value ? 'bg-accent text-foreground' : 'text-muted-foreground')}
        >
          {correcting ? (
            'Not that'
          ) : (
            <>
              <span className="text-muted-foreground">To</span>
              <span className={cn('truncate', value && 'font-medium')}>{label}</span>
              {I.chev}
            </>
          )}
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        className="w-80 p-0"
        onKeyDown={keep}
        onEscapeKeyDown={oneLayer}
        onCloseAutoFocus={(e) => {
          e.preventDefault()
          onPicked()
        }}
      >
        {open && (
          <Command
            className="rounded-lg p-0"
            filter={(_, q, names) => (names?.some((n) => n.toLowerCase().includes(q.trim().toLowerCase())) ? 1 : 0)}
          >
            <CommandInput placeholder="To…" />
            <CommandList>
              <CommandEmpty>No open thread by that name</CommandEmpty>
              <CommandGroup>
                <CommandItem value="this" keywords={['This thread']} onSelect={() => pick(null)} data-checked={!value && !correcting}>
                  This thread
                </CommandItem>
              </CommandGroup>
              <CommandGroup heading="New thread">
                {canNest && (
                  <CommandItem value="under" keywords={['New thread under this one']} onSelect={() => pick({ kind: 'new', under: true })} data-checked={value?.kind === 'new' && value.under}>
                    Under this one
                  </CommandItem>
                )}
                <CommandItem value="own" keywords={['New thread on its own']} onSelect={() => pick({ kind: 'new', under: false })} data-checked={value?.kind === 'new' && !value.under}>
                  On its own
                </CommandItem>
              </CommandGroup>
              <CommandGroup heading="Another thread">
                {surface.places(thread.id).map((t) => (
                  <CommandItem key={t.id} value={t.id} keywords={[t.title]} onSelect={() => pick({ kind: 'thread', id: t.id, title: t.title })} data-checked={value?.kind === 'thread' && value.id === t.id}>
                    <span className={cn('flex w-2.5 flex-none justify-center', t.depth > 1 && 'ml-4')}>
                      <Mk mark={t.mark} small />
                    </span>
                    <span className="min-w-0 truncate">{t.title}</span>
                  </CommandItem>
                ))}
              </CommandGroup>
            </CommandList>
          </Command>
        )}
      </PopoverContent>
    </Popover>
  )
}
