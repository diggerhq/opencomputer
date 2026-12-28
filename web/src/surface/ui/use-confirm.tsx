import { useState, type ReactNode } from 'react'
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'

// ---- asking before something that cannot be taken back ----

export interface Ask {
  title: string
  description?: ReactNode
  confirmLabel: string
  destructive?: boolean
  onConfirm(): void
  // A second way to go on, beside the first: Delete's "keep the threads under it".
  alt?: { label: string; onConfirm(): void }
}

// `ask(...)` opens the dialog; render `dialog` once in the component.
export function useConfirm(): [(a: Ask) => void, ReactNode] {
  const [a, setA] = useState<Ask | null>(null)
  const run = (f?: () => void) => {
    f?.()
    setA(null)
  }
  const dialog = (
    <AlertDialog open={!!a} onOpenChange={(open) => !open && setA(null)}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{a?.title}</AlertDialogTitle>
          {a?.description ? (
            <AlertDialogDescription>{a.description}</AlertDialogDescription>
          ) : null}
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          {a?.alt && (
            <Button variant="outline" onClick={() => run(() => a.alt?.onConfirm())}>
              {a.alt.label}
            </Button>
          )}
          <Button
            onClick={() => run(() => a?.onConfirm())}
            tone={a?.destructive ? 'destructive' : undefined}
          >
            {a?.confirmLabel}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
  return [setA, dialog]
}
