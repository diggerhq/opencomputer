import { useState, type KeyboardEvent } from 'react'
import { Button } from '@/components/ui/button'
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from '@/components/ui/command'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { cn } from '@/lib/utils'
import { useSurface } from '../hooks'
import { Mk } from './Mark'
import { oneLayer } from './one-layer'

// Where a message sent Elsewhere goes after all (work 182), said by the person.
export type To = { kind: 'new'; how: 'fork' | 'under' | 'own' } | { kind: 'thread'; id: string; title: string }

const keep = (e: KeyboardEvent) => e.stopPropagation()

export function ToPicker({
  from,
  onPick,
  onPicked,
  canFork,
  canNest,
  label = 'Not that',
}: {
  // The thread it was written in; null when that was home.
  from: string | null
  // Null: that thread.
  onPick: (to: To | null) => void
  onPicked: () => void
  // A new thread can start with that one's conversation. Else one may still go under it, where the depth allows.
  canFork: boolean
  canNest: boolean
  label?: string
}) {
  const surface = useSurface()
  const [open, setOpen] = useState(false)
  const pick = (to: To | null) => {
    onPick(to)
    setOpen(false)
  }
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button variant="ghost" size="sm" onKeyDown={keep} className="text-muted-foreground h-7 px-2 text-xs font-normal">
          {label}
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
              {from && (
                <CommandGroup>
                  <CommandItem value="this" keywords={['This thread', surface.get().rows.session.get(from)?.title ?? '']} onSelect={() => pick(null)}>
                    This thread
                  </CommandItem>
                </CommandGroup>
              )}
              <CommandGroup heading="New thread">
                {canFork ? (
                  <CommandItem value="fork" keywords={['Fork of this one']} onSelect={() => pick({ kind: 'new', how: 'fork' })}>
                    Fork of this one
                  </CommandItem>
                ) : (
                  canNest && (
                    <CommandItem value="under" keywords={['New thread under this one']} onSelect={() => pick({ kind: 'new', how: 'under' })}>
                      Under this one
                    </CommandItem>
                  )
                )}
                <CommandItem value="own" keywords={['New thread on its own']} onSelect={() => pick({ kind: 'new', how: 'own' })}>
                  On its own
                </CommandItem>
              </CommandGroup>
              <CommandGroup heading="Another thread">
                {surface.places(from).map((t) => (
                  <CommandItem key={t.id} value={t.id} keywords={[t.title]} onSelect={() => pick({ kind: 'thread', id: t.id, title: t.title })}>
                    <span className={cn('flex w-2.5 flex-none justify-center', t.nested && 'ml-4')}>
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
