import type { ComponentProps, ReactNode } from 'react'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '@/components/ui/dialog'
import { cn } from '@/lib/utils'

// A dialog for a task with parts to read and choose from: a head, parts that scroll, and a foot that
// stays, with what the button will do said beside it. On a phone it is the whole screen. Its content may
// be a step that gives way to the next (TaskHead, TaskBody and TaskFoot are its direct children), so a
// task of several steps stays in one dialog.

export function TaskDialog({
  open,
  onOpenChange,
  narrow = false,
  onEscapeKeyDown,
  onKeyDown,
  children,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** For a form of a field or two. */
  narrow?: boolean
  children: ReactNode
} & Pick<
  ComponentProps<typeof DialogContent>,
  'onEscapeKeyDown' | 'onKeyDown'
>) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        showCloseButton={false}
        onEscapeKeyDown={onEscapeKeyDown}
        onKeyDown={onKeyDown}
        className={cn(
          'top-[8vh] flex max-h-[84vh] translate-y-0 flex-col gap-0 overflow-hidden rounded-xl p-0',
          'phone:inset-0 phone:top-0 phone:h-dvh phone:max-h-none phone:max-w-none phone:translate-x-0 phone:rounded-none phone:border-0',
          narrow ? 'sm:max-w-120' : 'sm:max-w-140',
        )}
        onOpenAutoFocus={(event) => {
          // A field is for typing at once. A list of ticks, and what finds in it, is read first.
          const dialog = event.currentTarget as HTMLElement
          const field = dialog.querySelector<HTMLElement>(
            'input:not([type=checkbox], [type=radio], [type=search])',
          )
          event.preventDefault()
          ;(field ?? dialog).focus()
        }}
      >
        {children}
      </DialogContent>
    </Dialog>
  )
}

export function TaskHead({
  title,
  children,
}: {
  title: ReactNode
  children?: ReactNode
}) {
  return (
    <div className="phone:pt-[max(1rem,env(safe-area-inset-top))] px-5 pt-4 pb-3">
      <DialogTitle className="text-base leading-snug">{title}</DialogTitle>
      {children ? (
        <DialogDescription className="mt-1 text-pretty">
          {children}
        </DialogDescription>
      ) : null}
    </div>
  )
}

export function TaskBody({ className, ...props }: ComponentProps<'div'>) {
  return (
    <div
      className={cn('min-h-0 flex-1 overflow-y-auto border-t', className)}
      {...props}
    />
  )
}

/** One part of the body: what is chosen in it, how much of it or a small button (`aside`), and a line on what it means. */
export function TaskPart({
  title,
  aside,
  about,
  children,
}: {
  title: string
  aside?: ReactNode
  about?: ReactNode
  children: ReactNode
}) {
  return (
    <section
      aria-label={title}
      className="border-t px-5 py-3.5 first:border-t-0"
    >
      <div className="flex items-baseline gap-2">
        <h3 className="flex-1 text-sm font-medium">{title}</h3>
        {aside ? (
          <span className="text-muted-foreground text-xs tabular-nums">
            {aside}
          </span>
        ) : null}
      </div>
      {about ? (
        <p className="text-muted-foreground mt-0.5 text-xs text-pretty">
          {about}
        </p>
      ) : null}
      <div className="-mx-2 mt-2">{children}</div>
    </section>
  )
}

/** The foot. `note` says what pressing the button leads to; `error` takes its place, on a line above the buttons. */
export function TaskFoot({
  note,
  error,
  children,
}: {
  note?: ReactNode
  error?: ReactNode
  children: ReactNode
}) {
  return (
    <div className="bg-muted/30 phone:pb-[max(0.75rem,env(safe-area-inset-bottom))] flex flex-wrap items-center justify-end gap-x-4 gap-y-2.5 border-t px-5 py-3">
      {error ? (
        <p
          role="alert"
          className="text-destructive basis-full text-xs text-pretty"
        >
          {error}
        </p>
      ) : note ? (
        <p className="text-muted-foreground min-w-48 flex-1 text-xs text-pretty">
          {note}
        </p>
      ) : null}
      <div className="ml-auto flex items-center gap-2">{children}</div>
    </div>
  )
}
