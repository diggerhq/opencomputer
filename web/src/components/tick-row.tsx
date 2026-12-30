import { useId, type ReactNode } from 'react'
import { Checkbox } from '@/components/ui/checkbox'
import { cn } from '@/lib/utils'

/** A thing to tick in a list: its name, and a line on what ticking it means. The whole row is pressed. */
export function TickRow({
  checked,
  onChange,
  disabled = false,
  icon,
  title,
  mono = false,
  error,
  end,
  children,
}: {
  checked: boolean
  onChange: (checked: boolean) => void
  disabled?: boolean
  icon?: ReactNode
  title: ReactNode
  /** The title is a name a machine gave. */
  mono?: boolean
  /** Why it cannot be had, and what to do about it. */
  error?: ReactNode
  /** At the row's right edge: a fact, or a control pressed on its own. */
  end?: ReactNode
  children?: ReactNode
}) {
  const about = useId()
  return (
    <div
      className={cn(
        'phone:min-h-12 relative flex min-h-9 items-start gap-3 rounded-md px-2 py-1.5',
        !disabled && 'hover:bg-hover',
        error && 'bg-destructive/5 hover:bg-destructive/10',
      )}
    >
      <Checkbox
        id={`${about}-tick`}
        checked={checked}
        disabled={disabled}
        aria-invalid={error ? true : undefined}
        onCheckedChange={(next) => onChange(next === true)}
        aria-describedby={
          [children && about, error && `${about}-error`]
            .filter(Boolean)
            .join(' ') || undefined
        }
        className="mt-0.5"
      />
      <div className="min-w-0 flex-1">
        {/* Named by its title alone, and laid over the whole row so that all of it is pressed. */}
        <label
          htmlFor={`${about}-tick`}
          className={cn(
            'flex items-center gap-1.5 text-sm after:absolute after:inset-0',
            mono && 'text-meta font-mono break-all',
          )}
        >
          {icon ? (
            <span className="text-muted-foreground [&_svg]:size-3.5">
              {icon}
            </span>
          ) : null}
          {title}
        </label>
        {children ? (
          // A button in it stands above the label.
          <div
            id={about}
            className="text-muted-foreground text-xs text-pretty [&_button]:relative [&_button]:z-1"
          >
            {children}
          </div>
        ) : null}
        {error ? (
          <p
            id={`${about}-error`}
            className="text-destructive text-xs text-pretty"
          >
            {error}
          </p>
        ) : null}
      </div>
      {/* As tall as the title's line, so a control in it does not make the row taller. */}
      {end ? (
        <div className="text-muted-foreground relative z-1 flex h-5 flex-none items-center text-xs">
          {end}
        </div>
      ) : null}
    </div>
  )
}
