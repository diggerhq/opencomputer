import { useState, type KeyboardEvent } from 'react'
import { Button } from '@/components/ui/button'
import { Command, CommandEmpty, CommandInput, CommandItem, CommandList } from '@/components/ui/command'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { cn } from '@/lib/utils'
import { useS, useSurface } from '../hooks'
import { I } from './icons'
import { Mk } from './Mark'
import { oneLayer } from './one-layer'

const keep = (e: KeyboardEvent) => e.stopPropagation()

// Where a new thread goes: at the top, or in a thread (work 181). Every box that starts one shows
// it, so the place is read before sending.
export function PlacePicker({
  value,
  onChange,
  onPicked,
}: {
  value: string | null
  onChange: (id: string | null) => void
  // Picked: the caret goes back to the text.
  onPicked?: () => void
}) {
  const surface = useSurface()
  const [open, setOpen] = useState(false)
  const here = useS((s) => s.loc.thread)
  const title = useS((s) => (value ? s.rows.session.get(value)?.title || 'Untitled' : null))
  const pick = (id: string | null) => {
    onChange(id)
    setOpen(false)
  }
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          // Its keys are its own: the palette around it reads Enter and the arrows as its list's.
          onKeyDown={keep}
          className={cn('h-7 max-w-72 gap-1 px-2 text-xs font-normal', value ? 'bg-accent text-foreground' : 'text-muted-foreground')}
        >
          <span className="truncate">
            New thread
            {title && (
              <>
                {' in '}
                <span className="font-medium">{title}</span>
              </>
            )}
          </span>
          {I.chev}
        </Button>
      </PopoverTrigger>
      <PopoverContent
        className="w-80 p-0"
        onKeyDown={keep}
        onEscapeKeyDown={oneLayer}
        onCloseAutoFocus={(e) => {
          if (!onPicked) return
          e.preventDefault()
          onPicked()
        }}
      >
        {open && (
          <Command
            className="rounded-lg p-0"
            // By title: an id never matches what is typed.
            filter={(_, q, names) => (names?.some((n) => n.toLowerCase().includes(q.trim().toLowerCase())) ? 1 : 0)}
          >
            <CommandInput placeholder="New thread in…" />
            <CommandList className="p-1">
              <CommandEmpty>No open thread by that name</CommandEmpty>
              <CommandItem value="top" keywords={['On its own']} onSelect={() => pick(null)} data-checked={value === null}>
                <span className="w-2.5" />
                On its own
              </CommandItem>
              {surface.places().map((t) => (
                <CommandItem
                  key={t.id}
                  value={t.id}
                  keywords={[t.title]}
                  onSelect={() => pick(t.id)}
                  data-checked={value === t.id}
                >
                  <span className={cn('flex w-2.5 flex-none justify-center', t.depth > 1 && t.id !== here && 'ml-4')}>
                    <Mk mark={t.mark} small />
                  </span>
                  <span className="min-w-0 truncate">{t.title}</span>
                  {t.id === here && <span className="text-muted-foreground flex-none text-xs">open now</span>}
                </CommandItem>
              ))}
            </CommandList>
          </Command>
        )}
      </PopoverContent>
    </Popover>
  )
}
