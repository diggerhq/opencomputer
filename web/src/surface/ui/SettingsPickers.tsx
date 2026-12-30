import { useQuery } from '@tanstack/react-query'
import type { SettingsPatch } from '@opencomputer/sdk/computer'
import { Select } from '@/components/form'
import { cn } from '@/lib/utils'
import { useSurface } from '../hooks'
import { PhoneSettings } from '../phone/PhoneSettings'
import { usePhone } from '../phone/use-phone'
import { oneLayer } from './one-layer'

// The model and effort a session is started with or changed to, from the
// computer's capabilities. `onChange` gets the one field changed. No mode is
// offered: a session runs in the server's default one.

const PICKER =
  'text-muted-foreground hover:bg-hover hover:text-foreground h-7 w-auto border-transparent px-2 text-xs whitespace-nowrap'
const ROW = 'text-foreground text-sm'

export function SettingsPickers({
  value,
  onChange,
  onCloseAutoFocus,
  row = false,
}: {
  value: SettingsPatch
  onChange: (patch: SettingsPatch) => void
  onCloseAutoFocus?: (e: Event) => void
  // The value of a settings row, not a tool of the box: in its size and colour.
  row?: boolean
}) {
  const surface = useSurface()
  const phone = usePhone()
  const { data: caps, isError } = useQuery({
    queryKey: ['surface', surface.me, 'capabilities'],
    queryFn: () => surface.capabilities(),
    staleTime: 5 * 60_000,
  })
  // The row keeps its height while the capabilities load, so the composer does not jump.
  if (!caps) return isError ? null : <div className="h-7" aria-hidden />
  const model =
    caps.models.find((m) => m.id === value.model) ??
    caps.models.find((m) => m.default) ??
    caps.models[0]
  // Unset runs at the computer's default (DEFAULT_EFFORT in computer/src/tiers.ts).
  const effort = value.effort ?? (model?.efforts.includes('medium') ? 'medium' : (model?.efforts[0] ?? ''))
  const setModel = (id: string) => {
    const next = caps.models.find((m) => m.id === id)
    // An effort the new model does not take is dropped, or a start is refused.
    const keep = !value.effort || !!next?.efforts.includes(value.effort)
    onChange(keep ? { model: id } : { model: id, effort: undefined })
  }
  const setEffort = (e: string) => onChange({ effort: e })
  if (phone) return model ? <PhoneSettings models={caps.models} model={model} effort={effort} onModel={setModel} onEffort={setEffort} row={row} /> : null
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1">
      {caps.models.length > 1 && (
        <Select
          value={model?.id ?? ''}
          onValueChange={setModel}
          options={caps.models.map((m) => ({ value: m.id, label: m.name }))}
          className={cn(PICKER, row && ROW)}
          onEscapeKeyDown={oneLayer}
          onCloseAutoFocus={onCloseAutoFocus}
        />
      )}
      {model && model.efforts.length > 1 && (
        <Select
          value={effort}
          onValueChange={setEffort}
          options={model.efforts.map((e) => ({ value: e, label: e }))}
          className={cn(PICKER, 'capitalize', row && ROW)}
          onEscapeKeyDown={oneLayer}
          onCloseAutoFocus={onCloseAutoFocus}
        />
      )}
    </div>
  )
}
