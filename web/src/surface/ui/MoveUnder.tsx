import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from '@/components/ui/command'
import { useSurface } from '../hooks'
import { Mk } from './Mark'
import { movePicks } from './move-picks'

// Move under, in the thread's menu: a short menu of the threads it most likely goes under, the ones
// most lately at work, and a box like Elsewhere's (ToPicker) that finds any other by its name.

// The menu's own keys (typeahead, arrows that close the submenu) stay out of the box.
const keep = (e: KeyboardEvent) => {
  if (e.key !== 'Escape') e.stopPropagation()
}

export function MoveUnder({ sid, close }: { sid: string; close: () => void }) {
  const surface = useSurface()
  const [q, setQ] = useState('')
  // Open, the box takes what is typed, as Elsewhere's does.
  const box = useRef<HTMLInputElement>(null)
  useEffect(() => box.current?.focus(), [])
  const targets = useMemo(() => surface.targets(sid), [surface, sid])
  const { shown, more } = movePicks(targets, q)
  return (
    <Command className="w-72 rounded-lg p-0" shouldFilter={false} onKeyDown={keep}>
      <CommandInput ref={box} placeholder="Under…" value={q} onValueChange={setQ} />
      <CommandList>
        <CommandEmpty>No open thread by that name</CommandEmpty>
        {shown.length > 0 && (
          <CommandGroup heading={q.trim() ? undefined : 'Lately'}>
            {shown.map((t) => (
              <CommandItem
                key={t.id}
                value={t.id}
                onSelect={() => {
                  close()
                  surface.place(sid, t.id)
                }}
              >
                <span className="flex w-2.5 flex-none justify-center">
                  <Mk mark={t.mark} small />
                </span>
                <span className="min-w-0 truncate">{t.title}</span>
              </CommandItem>
            ))}
          </CommandGroup>
        )}
        {more > 0 && (
          <div className="text-muted-foreground px-3 pt-1 pb-2 text-xs">
            Type to find {more === 1 ? 'one more' : `${more} more`}
          </div>
        )}
      </CommandList>
    </Command>
  )
}
