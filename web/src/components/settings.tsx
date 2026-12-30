import { Check, Copy } from 'lucide-react'
import { useId, useState, type ComponentProps, type ReactNode } from 'react'
import { Input } from '@/components/form'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { Spinner } from '@/components/ui/spinner'
import { notifyError } from '@/lib/errors'
import { useTransientFlag } from '@/lib/use-transient-flag'
import { cn } from '@/lib/utils'

// The anatomy of a settings page: sections with a title and one sentence
// above a single panel, and rows inside it separated by hairlines. Every row
// is the same three columns, so their edges line up across all sections: a
// 10rem label, the value or control, and a trailing action on the panel's
// right edge. On a phone the label stacks above the value and the action
// stays at the right of the value's line. Every section of /settings uses
// it, including ones mounted from elsewhere, and so does a bot's own Settings
// page, so they read as one app.

export function SettingsSection({
  id,
  title,
  label,
  description,
  action,
  children,
}: {
  /** On the section, as a link target. */
  id?: string
  /** Omit for a panel that needs no heading; then give it a `label`. */
  title?: ReactNode
  /** The section's name to a screen reader, when it has no title. */
  label?: string
  description?: ReactNode
  /** On the title's line, on the right (one small button). */
  action?: ReactNode
  children: ReactNode
}) {
  const titleId = useId()
  return (
    <section
      id={id}
      aria-labelledby={title ? titleId : undefined}
      aria-label={title ? undefined : label}
      className="scroll-mt-6"
    >
      {title ? (
        <div className="mb-3">
          <div className="flex items-center justify-between gap-4">
            <h2 id={titleId} className="text-sm font-semibold">
              {title}
            </h2>
            {/* Taller than the title's line; it hangs over it, centred. */}
            {action ? <div className="-my-1 shrink-0">{action}</div> : null}
          </div>
          {description ? (
            <p className="text-muted-foreground mt-0.5 text-sm">
              {description}
            </p>
          ) : null}
        </div>
      ) : null}
      <div
        data-slot="settings-panel"
        className="bg-panel divide-y rounded-lg border empty:hidden"
      >
        {children}
      </div>
    </section>
  )
}

const rowGrid =
  'grid min-h-13 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1 px-5 py-2 text-sm sm:grid-cols-[10rem_minmax(0,1fr)_auto] sm:gap-y-0'

export function SettingsRow({
  label,
  htmlFor,
  indent = false,
  action,
  className,
  children,
}: {
  /**
   * Omit for a row that is all value (a member, a note): it then starts at
   * the label's edge, unless `indent` keeps it in the value column.
   */
  label?: ReactNode
  /** Makes the label a <label> for this control. */
  htmlFor?: string
  indent?: boolean
  /** In the trailing column, on the panel's right edge. */
  action?: ReactNode
  className?: string
  children?: ReactNode
}) {
  const Label = htmlFor ? 'label' : 'div'
  return (
    <div data-slot="settings-row" className={cn(rowGrid, className)}>
      {label ? (
        <Label
          data-slot="settings-label"
          htmlFor={htmlFor}
          className="text-muted-foreground col-span-2 sm:col-span-1"
        >
          {label}
        </Label>
      ) : indent ? (
        <div className="hidden sm:block" />
      ) : null}
      <div
        data-slot="settings-value"
        className={cn('min-w-0', !label && !indent && 'sm:col-span-2')}
      >
        {children}
      </div>
      <div
        data-slot="settings-action"
        className="flex items-center justify-end gap-2"
      >
        {action}
      </div>
    </div>
  )
}

/**
 * The one style of a trailing action (Manage billing, Copy, Edit, Open on
 * GitHub): a small ghost button, muted.
 */
export function SettingsAction({
  size = 'sm',
  ...props
}: ComponentProps<typeof Button>) {
  return <Button variant="ghost" size={size} tone="muted" {...props} />
}

/** Copy, then "Copied" with a check for a moment once the clipboard has it. */
export function CopyAction({
  value,
  label = 'Copy',
}: {
  value: string
  label?: string
}) {
  const [copied, markCopied] = useTransientFlag(1500)
  return (
    <SettingsAction
      type="button"
      onClick={() =>
        void navigator.clipboard
          .writeText(value)
          .then(markCopied, (e) =>
            notifyError("Couldn't copy to clipboard.", e),
          )
      }
    >
      {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
      {copied ? 'Copied' : label}
    </SettingsAction>
  )
}

/**
 * A row with one line of text to edit in place: Cancel and Save appear while
 * it differs from what is saved, Enter saves, Escape puts it back, and
 * "Saved" shows for a moment once `onSave` resolves: when the server has it.
 * What it rejects with is said under the text, which then stays.
 */
export function SettingsTextRow({
  id,
  label,
  value,
  maxLength,
  onSave,
}: {
  id: string
  label: string
  value: string
  maxLength?: number
  onSave: (value: string) => Promise<unknown>
}) {
  // What is typed over the saved value; null = not edited (avoids an effect
  // to sync the field with what the server says).
  const [draft, setDraft] = useState<string | null>(null)
  // What the server took, until `value` moves on from what it was then.
  const [taken, setTaken] = useState<{ text: string; over: string } | null>(
    null,
  )
  const [saving, setSaving] = useState(false)
  const [saved, markSaved] = useTransientFlag(2000)
  const [refused, setRefused] = useState<string | null>(null)
  if (taken && taken.over !== value) setTaken(null)
  const now = taken?.over === value ? taken.text : value
  const text = draft ?? now
  const next = text.trim()
  const changed = next !== '' && next !== now.trim()

  const edit = (to: string | null) => {
    setDraft(to)
    setRefused(null)
  }
  const save = async () => {
    setSaving(true)
    setRefused(null)
    try {
      await onSave(next)
      setTaken({ text: next, over: value })
      setDraft(null)
      markSaved()
    } catch (e) {
      setRefused(e instanceof Error ? e.message : String(e))
    } finally {
      setSaving(false)
    }
  }

  return (
    <SettingsRow
      label={label}
      htmlFor={id}
      action={
        changed || saving ? (
          <>
            <SettingsAction
              type="button"
              onClick={() => edit(null)}
              disabled={saving}
            >
              Cancel
            </SettingsAction>
            <Button
              type="submit"
              form={`${id}-form`}
              size="sm"
              disabled={saving}
            >
              {saving ? <Spinner /> : null}
              Save
            </Button>
          </>
        ) : saved ? (
          <span className="text-muted-foreground inline-flex items-center gap-1.5 px-2.5">
            <Check className="size-3.5" aria-hidden />
            Saved
          </span>
        ) : null
      }
    >
      <form
        id={`${id}-form`}
        onSubmit={(e) => {
          e.preventDefault()
          if (changed && !saving) void save()
        }}
      >
        <Input
          id={id}
          value={text}
          maxLength={maxLength}
          // Not `disabled`, which would take the focus out of it.
          readOnly={saving}
          aria-invalid={!!refused}
          aria-describedby={refused ? `${id}-refused` : undefined}
          onChange={(e) => edit(e.target.value)}
          onKeyDown={(e) => e.key === 'Escape' && !saving && edit(null)}
          className="max-w-80"
          autoComplete="off"
        />
        {refused ? (
          <p
            id={`${id}-refused`}
            role="alert"
            className="text-destructive text-meta mt-1.5 text-pretty"
          >
            Not saved. {refused}
          </p>
        ) : null}
      </form>
    </SettingsRow>
  )
}

/** A loading row in the same anatomy: a label and a value of quiet bars. */
export function SettingsRowSkeleton({ label = true }: { label?: boolean }) {
  return (
    <div className={rowGrid}>
      {label ? (
        <Skeleton className="col-span-2 h-3.5 w-20 sm:col-span-1" />
      ) : null}
      <Skeleton
        className={cn('h-3.5 w-48 max-w-full', !label && 'sm:col-span-2')}
      />
      <div />
    </div>
  )
}
