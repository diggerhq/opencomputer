import type { ReactNode } from 'react'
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
  children,
}: {
  checked: boolean
  onChange: (checked: boolean) => void
  disabled?: boolean
  icon?: ReactNode
  title: ReactNode
  /** The title is a name a machine gave. */
  mono?: boolean
  children?: ReactNode
}) {
  return (
    <label
      className={cn(
        'phone:min-h-12 flex min-h-9 items-start gap-3 rounded-md px-2 py-1.5',
        !disabled && 'hover:bg-hover',
      )}
    >
      <Checkbox
        checked={checked}
        disabled={disabled}
        onCheckedChange={(next) => onChange(next === true)}
        className="mt-0.5"
      />
      <span className="min-w-0 flex-1">
        <span
          className={cn(
            'flex items-center gap-1.5 text-sm',
            mono && 'text-meta font-mono break-all',
          )}
        >
          {icon ? (
            <span className="text-muted-foreground [&_svg]:size-3.5">
              {icon}
            </span>
          ) : null}
          {title}
        </span>
        {children ? (
          <span className="text-muted-foreground block text-xs text-pretty">
            {children}
          </span>
        ) : null}
      </span>
    </label>
  )
}
