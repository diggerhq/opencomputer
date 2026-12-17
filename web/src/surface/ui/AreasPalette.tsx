import { useEffect, useMemo, useState } from 'react'
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList, CommandShortcut } from '@/components/ui/command'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import { useA, useAreas } from '../areas-hooks'
import { workLine, workTitle } from '../store/area-views'
import { WorkMark } from './WorkMark'

// ⌘K over areas and work: go to an area, a piece of open work, "Needs you"
// or the sessions. A piece of work opens in focus.

export function AreasPalette() {
  const [open, setOpen] = useState(false)
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setOpen((o) => !o)
      }
    }
    window.addEventListener('keydown', on)
    return () => window.removeEventListener('keydown', on)
  }, [])
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent showCloseButton={false} className="top-[18vh] translate-y-0 gap-0 overflow-hidden rounded-xl p-0 sm:max-w-150" data-slot="areas-palette">
        <DialogTitle className="sr-only">Go to</DialogTitle>
        <DialogDescription className="sr-only">Goes to an area, a piece of work, Needs you or the sessions</DialogDescription>
        {open && <Items close={() => setOpen(false)} />}
      </DialogContent>
    </Dialog>
  )
}

function Items({ close }: { close: () => void }) {
  const areas = useAreas()
  const order = useA((s) => s.order)
  const rows = useA((s) => s.rows)
  const works = useA((s) => s.works)
  const needs = useA((s) => s.needs.count)
  const open = useMemo(
    () =>
      [...works.values()]
        .filter((w) => w.state !== 'ended' && !w.lapsed)
        .sort((a, b) => (a.work.stateAt ?? '') < (b.work.stateAt ?? '') ? 1 : -1),
    [works],
  )
  const run = (fn: () => void) => () => {
    close()
    fn()
  }
  return (
    <Command loop className="rounded-none! p-0">
      <CommandInput placeholder="Go to an area or a piece of work" />
      <CommandList className="max-h-[min(420px,60vh)] p-1">
        <CommandEmpty>Nothing by that name.</CommandEmpty>
        <CommandGroup heading="Go to">
          <CommandItem value="Needs you" onSelect={run(() => areas.go({ screen: 'needs' }))}>
            Needs you
            {needs > 0 && <CommandShortcut className="tabular-nums">{needs}</CommandShortcut>}
          </CommandItem>
          <CommandItem value="Sessions" onSelect={run(() => areas.go({ screen: 'sessions', filter: {} }))}>
            Sessions
          </CommandItem>
        </CommandGroup>
        <CommandGroup heading="Areas">
          {order.map((id) => {
            const a = rows.area.get(id)
            if (!a) return null
            return (
              <CommandItem key={id} value={`area ${a.name} ${id}`} onSelect={run(() => areas.openArea(id))}>
                <span className="min-w-0 truncate">{a.name}</span>
                {a.heldTo && <span className="text-muted-foreground min-w-0 flex-1 truncate text-xs">{a.heldTo}</span>}
              </CommandItem>
            )
          })}
        </CommandGroup>
        {open.length > 0 && (
          <CommandGroup heading="Work">
            {open.map((w) => (
              <CommandItem
                key={w.work.id}
                value={`work ${workTitle(w.work)} ${w.area?.name ?? ''} ${w.work.id}`}
                onSelect={run(() => areas.go({ screen: 'focus', work: w.work.id }))}
              >
                <WorkMark mark={w.mark} />
                <span className="min-w-0 flex-none truncate sm:max-w-[50%]">{workTitle(w.work)}</span>
                <span className="text-muted-foreground min-w-0 flex-1 truncate text-xs max-sm:hidden">{workLine(w)}</span>
                {w.area && <CommandShortcut className="tracking-normal">{w.area.name}</CommandShortcut>}
              </CommandItem>
            ))}
          </CommandGroup>
        )}
      </CommandList>
    </Command>
  )
}
