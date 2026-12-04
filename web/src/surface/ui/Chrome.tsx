import { useEffect, useRef } from 'react'
import { toast } from 'sonner'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Kbd, KbdGroup } from '@/components/ui/kbd'
import { useS, useSurface } from '../hooks'
import { pullNumber } from '../store/pulls'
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
                      Z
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
  ['New', ['N']],
  ['New track', ['⇧N']],
  ['Start from anywhere', ['⌘K']],
  ['Reply', ['R']],
  ['Done', ['E']],
  ['Merge the pull request, when a thread suggests done', ['M']],
  ['Undo', ['Z']],
  ['Put the thread in a track', ['T']],
  ['Review changes', ['Space']],
  ['Summary or full diff, in a review', ['F']],
  ['Layout', ['1', '2', '3']],
  ['Hide or show the list', ['[']],
  ['Hide or show the side pane, on a track', [']']],
  ['Close one layer', ['Esc']],
  ['This sheet', ['?']],
]

export function KeysSheet() {
  const surface = useSurface()
  const on = useS((s) => s.keysSheet)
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
      </DialogContent>
    </Dialog>
  )
}

// A merge held back by checks or reviews (work 118): the person says whether
// to force it past them or wait. GitHub's own rules still hold either way.
export function MergeBlocked() {
  const surface = useSurface()
  const blocked = useS((s) => s.mergeBlocked)
  const n = useS((s) => {
    const r = s.mergeBlocked ? s.rows.result.get(s.mergeBlocked.resultId) : undefined
    return r ? pullNumber(r) : null
  })
  return (
    <AlertDialog open={blocked !== null} onOpenChange={(open) => !open && surface.dismissMergeBlocked()}>
      <AlertDialogContent onEscapeKeyDown={oneLayer}>
        <AlertDialogHeader>
          <AlertDialogTitle>Merge blocked</AlertDialogTitle>
          <AlertDialogDescription>
            {n ? `#${n}` : 'The pull request'} was not merged: {blocked?.why}. Wait for it, or force the merge now.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Wait</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={() => surface.forceMerge()}>
            Force merge
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
