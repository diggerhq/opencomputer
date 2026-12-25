import { useEffect, useRef } from 'react'
import { toast } from 'sonner'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Kbd, KbdGroup } from '@/components/ui/kbd'
import { Switch } from '@/components/ui/switch'
import { useS, useSurface } from '../hooks'
import { actorOn } from '../store/routes'
import { oneLayer } from './one-layer'

// What the surface says, through sonner: the store decides when a toast comes
// and goes; what can be undone carries Undo (Z), an error may carry a way on.
export function Toasts() {
  const surface = useSurface()
  const toasts = useS((s) => s.toasts)
  const shown = useRef(new Set<string>())
  useEffect(() => {
    const now = new Set(toasts.map((t) => t.id))
    for (const id of shown.current) if (!now.has(id)) toast.dismiss(id)
    for (const t of toasts) {
      if (shown.current.has(t.id)) continue
      const undo = t.undo
      const act = t.action
      ;(t.tone === 'error' ? toast.error : undo ? toast.success : toast)(
        t.text,
        {
          id: t.id,
          duration: Infinity,
          onDismiss: () => surface.dismissToast(t.id),
          action: undo
            ? {
                label: (
                  <>
                    Undo{' '}
                    <Kbd className="bg-transparent text-inherit opacity-60">
                      ⌘Z
                    </Kbd>
                  </>
                ),
                onClick: () => {
                  undo()
                  surface.dismissToast(t.id)
                },
              }
            : act
              ? {
                  label: act.label,
                  onClick: () => {
                    act.run()
                    surface.dismissToast(t.id)
                  },
                }
              : undefined,
        },
      )
    }
    shown.current = now
  }, [surface, toasts])
  useEffect(() => () => shown.current.forEach((id) => toast.dismiss(id)), [])
  return null
}

// Spec section 12.
const KEYS: [string, string[]][] = [
  ['Move in the list', ['J', 'K']],
  ['Home', ['⌘⇧H']],
  ['New thread', ['⌘⇧O']],
  ['Start from anywhere', ['⌘K']],
  ['Reply', ['⌘R']],
  ['Done', ['⌘E']],
  ['Merge the pull request, when a thread suggests done', ['⌘⇧M']],
  ['Undo', ['⌘Z']],
  ['Review changes', ['Space']],
  ['Summary or full diff, in a review', ['⌘⇧F']],
  ['Inspect: every thread, raw', ['⌘I']],
  ['Hide or show the list', ['[']],
  ['Hide or show the side column, on a thread', [']']],
  ['Close one layer', ['Esc']],
  ['This sheet', ['?']],
]

export function KeysSheet() {
  const surface = useSurface()
  const on = useS((s) => s.keysSheet)
  const actor = useS((s) => actorOn(s.rows, s.me))
  return (
    <Dialog open={on} onOpenChange={(open) => surface.setKeysSheet(open)}>
      <DialogContent className="sm:max-w-130" onEscapeKeyDown={oneLayer}>
        <DialogHeader>
          <DialogTitle>Shortcuts</DialogTitle>
          <DialogDescription className="sr-only">
            Keys for the frequent actions
          </DialogDescription>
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
        <div className="flex items-start gap-3 border-t pt-4">
          <label htmlFor="file-for-me" className="min-w-0 flex-1">
            <span className="block font-medium">File things for me</span>
            <span className="text-muted-foreground text-meta block">
              Adds Elsewhere beside Send, for what is not for the thread you are in: a model picks the thread it fits, starts one, or moves and names your threads as you ask. It may also put threads you start from Slack or the API under one they are part of.
            </span>
          </label>
          <Switch id="file-for-me" checked={actor} onCheckedChange={(v) => surface.setActor(v)} />
        </div>
      </DialogContent>
    </Dialog>
  )
}
