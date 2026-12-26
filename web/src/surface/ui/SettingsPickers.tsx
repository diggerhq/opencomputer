import { useEffect, useRef } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { SettingsPatch } from '@opencomputer/sdk/computer'
import { Select } from '@/components/form'
import { useCreditState } from '@/hooks/useCreditState'
import {
  computerQueryKey,
  getComputer,
  type ComputerStatus,
} from '@/managed-agents/computer-api'
import { useSurface } from '../hooks'
import { oneLayer } from './one-layer'

// The model and effort a session is started with or changed to, from the
// computer's capabilities. `onChange` gets the one field changed. No mode is
// offered: a session runs in the server's default one.
//
// A model that can't run is shown but not offered: a Codex model needs a
// connected ChatGPT plan, and a Claude model needs a connected Claude plan or
// credits left (without either, every turn fails at the provider). A new
// session whose default can't run starts on one that can.

type Agent = NonNullable<ComputerStatus['agent']>

const NEEDS = { claude: 'Connect Claude', codex: 'Connect ChatGPT' } as const

function blocker(
  modelId: string,
  agent: Agent | undefined,
  outOfCredits: boolean,
): string | null {
  // An older backend says nothing about each plan: offer everything.
  if (!agent?.subscriptions) return null
  const harness = modelId.startsWith('gpt-')
    ? 'codex'
    : modelId.startsWith('claude-')
      ? 'claude'
      : null
  if (!harness) return null
  const health = agent.subscriptions[harness]?.health
  if (health === 'ok' || health === 'unchecked') return null
  if (harness === 'claude' && !outOfCredits) return null
  return NEEDS[harness]
}

const PICKER =
  'text-muted-foreground hover:bg-hover hover:text-foreground h-7 w-auto border-transparent px-2 text-xs whitespace-nowrap'

export function SettingsPickers({
  value,
  onChange,
  onCloseAutoFocus,
}: {
  value: SettingsPatch
  onChange: (patch: SettingsPatch) => void
  onCloseAutoFocus?: (e: Event) => void
}) {
  const surface = useSurface()
  const { data: caps, isError } = useQuery({
    queryKey: ['surface', surface.me, 'capabilities'],
    queryFn: () => surface.capabilities(),
    staleTime: 5 * 60_000,
  })
  // The desktop shell does not serve the computer route (see StartBox).
  const { data: computer } = useQuery({
    queryKey: computerQueryKey,
    queryFn: getComputer,
    enabled: surface.host.platform === 'web',
    staleTime: 30_000,
    retry: false,
  })
  const { creditsRemainingCents } = useCreditState()
  const outOfCredits =
    creditsRemainingCents !== undefined && creditsRemainingCents <= 0
  const models = (caps?.models ?? []).map((m) => ({
    ...m,
    blocked: blocker(m.id, computer?.agent, outOfCredits),
  }))
  const fallback =
    models.find((m) => m.default && !m.blocked) ??
    models.find((m) => !m.blocked)
  const model =
    models.find((m) => m.id === value.model) ??
    (models.find((m) => m.default)?.blocked ? fallback : undefined) ??
    models.find((m) => m.default) ??
    models[0]
  // A new session (no model yet) whose default can't run starts on the one shown.
  const switchTo =
    !value.model && model && !model.default ? model.id : undefined
  // Once per model: a session's settings update arrives after a round trip.
  const switched = useRef<string>(undefined)
  useEffect(() => {
    if (!switchTo || switched.current === switchTo) return
    switched.current = switchTo
    onChange({ model: switchTo })
  }, [switchTo, onChange])
  // The row keeps its height while the capabilities load, so the composer does not jump.
  if (!caps) return isError ? null : <div className="h-7" aria-hidden />
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1">
      {models.length > 1 && (
        <Select
          value={model?.id ?? ''}
          onValueChange={(m) => {
            const next = models.find((x) => x.id === m)
            // An effort the new model does not take is dropped, or a start is refused.
            const keep = !value.effort || !!next?.efforts.includes(value.effort)
            onChange(keep ? { model: m } : { model: m, effort: undefined })
          }}
          options={models.map((m) => ({
            value: m.id,
            label: m.name,
            ...(m.blocked ? { hint: m.blocked, disabled: true } : {}),
          }))}
          className={PICKER}
          onEscapeKeyDown={oneLayer}
          onCloseAutoFocus={onCloseAutoFocus}
        />
      )}
      {model && model.efforts.length > 1 && (
        <Select
          // Unset runs at the computer's default (DEFAULT_EFFORT in computer/src/tiers.ts).
          value={
            value.effort ??
            (model.efforts.includes('medium') ? 'medium' : model.efforts[0])
          }
          onValueChange={(e) => onChange({ effort: e })}
          options={model.efforts.map((e) => ({ value: e, label: e }))}
          className={`${PICKER} capitalize`}
          onEscapeKeyDown={oneLayer}
          onCloseAutoFocus={onCloseAutoFocus}
        />
      )}
    </div>
  )
}
