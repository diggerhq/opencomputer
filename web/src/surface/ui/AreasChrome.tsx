import { useEffect, useRef } from 'react'
import { toast } from 'sonner'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Kbd, KbdGroup } from '@/components/ui/kbd'
import { useA, useAreas } from '../areas-hooks'
import { oneLayer } from './one-layer'

// What stands over the view of areas and work: its toasts, the list of keys,
// and the two live regions (design 025 sections 5.7 and 8.12.10).

export function AreasToasts() {
  const areas = useAreas()
  const toasts = useA((s) => s.toasts)
  const shown = useRef(new Set<string>())
  useEffect(() => {
    const now = new Set(toasts.map((t) => t.id))
    for (const id of shown.current) if (!now.has(id)) toast.dismiss(id)
    for (const t of toasts) {
      if (shown.current.has(t.id)) continue
      const act = t.action
      toast(t.text, {
        id: t.id,
        duration: Infinity,
        onDismiss: () => areas.dismissToast(t.id),
        action: act
          ? {
              label: act.label,
              onClick: () => {
                act.run()
                areas.dismissToast(t.id)
              },
            }
          : undefined,
      })
    }
    shown.current = now
  }, [areas, toasts])
  useEffect(() => () => shown.current.forEach((id) => toast.dismiss(id)), [])
  return null
}

const KEYS: [string, string[]][] = [
  ['Move the selection', ['↑', '↓']],
  ['The same, outside the box', ['J', 'K']],
  ['Focus on the selected work', ['Enter']],
  ['The same, outside the box', ['O']],
  ['Put the cursor in the box', ['R']],
  ['New work here', ['N']],
  ['Done, on finished work', ['E']],
  ['Take a button of the selected ask', ['1', '4']],
  ['Undo, or take back an answer', ['Z']],
  ['Send now, interrupting', ['⌘⏎']],
  ['Take the highlighted suggestion', ['Tab']],
  ['Step the box back to the area', ['⌫']],
  ['Narrow or widen the sidebar', ['[']],
  ['Needs you', ['G', 'N']],
  ['Sessions', ['G', 'S']],
  ['One step back', ['Esc']],
  ['This list', ['?']],
]

export function AreasKeysSheet() {
  const areas = useAreas()
  const on = useA((s) => s.keysSheet)
  return (
    <Dialog open={on} onOpenChange={(open) => areas.setKeysSheet(open)}>
      <DialogContent className="sm:max-w-140" onEscapeKeyDown={oneLayer}>
        <DialogHeader>
          <DialogTitle>Shortcuts</DialogTitle>
          <DialogDescription>Letters act while the cursor is not in the box. Esc takes it out.</DialogDescription>
        </DialogHeader>
        <dl className="grid grid-cols-2 gap-x-6 gap-y-2 max-[700px]:grid-cols-1">
          {KEYS.map(([what, keys]) => (
            <div key={what} className="flex items-center gap-2">
              <dt className="text-muted-foreground">{what}</dt>
              <dd className="ml-auto">
                <KbdGroup>
                  {keys.map((k) => (
                    <Kbd key={k}>{k}</Kbd>
                  ))}
                </KbdGroup>
              </dd>
            </div>
          ))}
        </dl>
      </DialogContent>
    </Dialog>
  )
}

// The selection, the state line and the reply are said politely; a refusal
// or a failed delivery assertively.
export function LiveRegions() {
  const said = useA((s) => s.said)
  const alert = useA((s) => s.alert)
  return (
    <>
      <div className="sr-only" role="status" aria-live="polite">
        {said}
      </div>
      <div className="sr-only" role="alert" aria-live="assertive">
        {alert}
      </div>
    </>
  )
}
