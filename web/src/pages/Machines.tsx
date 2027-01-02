import { useState } from 'react'
import { Link } from 'react-router-dom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ApiError } from '@/api/errors'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { Input } from '@/components/form'
import { PageHeader } from '@/components/page-header'
import {
  SettingsAction,
  SettingsRow,
  SettingsSection,
} from '@/components/settings'
import { StatusBadge } from '@/components/status-badge'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { useAuth } from '@/hooks/useAuth'
import { useCreditState } from '@/hooks/useCreditState'
import { billingActionHref } from '@/lib/billing-onramp'
import { formatCiUsd, parseCap } from '@/lib/ci'
import { notifyError } from '@/lib/errors'
import { cn } from '@/lib/utils'
import {
  BURST_CHOICES,
  getMachines,
  machinesKeys,
  parseAlwaysOn,
  previewAlwaysOn,
  putMachinesSettings,
  alwaysOnConfirmText,
  type AlwaysOnPreview,
  type Machine,
  type MachinesSettings,
  type MachinesStatus,
} from '@/managed-agents/machines-api'
import { useOrg } from '@/managed-agents/work/api'

// The organization's machines (serverless-agents-ws work 224, design 036):
// how many are awake and busy, this month's burst minutes against the cap,
// each machine with its kind and state, and the three settings with their
// prices. Always-on machines never sleep and are billed monthly; burst
// machines wake when every awake machine is full and are billed per minute
// from prepaid credits, so without credits none wakes.

const KIND: Record<string, string> = {
  main: 'Main',
  alwaysOn: 'Always on',
  burst: 'Burst',
}

const STATE: Record<string, { status: string; label: string }> = {
  awake: { status: 'running', label: 'Awake' },
  waking: { status: 'starting', label: 'Waking' },
  asleep: { status: 'hibernated', label: 'Asleep' },
}

const number = new Intl.NumberFormat('en-US')
const usd = (dollars: number) => formatCiUsd(dollars * 100)

export default function Machines() {
  const org = useOrg()
  const status = useQuery({
    queryKey: machinesKeys.status(org),
    queryFn: getMachines,
    refetchInterval: (q) => (q.state.error ? false : 10_000),
  })
  return (
    <div className="mx-auto w-full max-w-3xl pb-16">
      <PageHeader
        title="Machines"
        description="Your computer, and the machines that take threads when it's full."
        className="mb-8"
      />
      {status.isLoading ? (
        <Skeleton role="status" aria-label="Loading" className="h-64" />
      ) : !status.data ? (
        <p className="text-muted-foreground text-sm">
          Couldn't load your machines.
        </p>
      ) : (
        <div className="space-y-10">
          <Kpis status={status.data} />
          <MachinesSection machines={status.data.machines} />
          <SettingsPanel status={status.data} />
        </div>
      )}
    </div>
  )
}

function Kpis({ status }: { status: MachinesStatus }) {
  const listed = status.machines.filter((m) => m.kind !== 'unused')
  const awake = listed.filter((m) => m.state === 'awake').length
  const threads = listed.reduce((sum, m) => sum + m.threads, 0)
  const { minutes, spentUsd, capUsd } = status.usage
  const share = capUsd > 0 ? Math.min(1, spentUsd / capUsd) : 0
  return (
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
      <Kpi label="Machines awake" value={`${awake} of ${listed.length}`} />
      <Kpi label="Threads running" value={number.format(threads)} />
      <Kpi label="Burst minutes this month" value={number.format(minutes)} />
      <Kpi label="Burst spend" value={`${usd(spentUsd)} of ${usd(capUsd)}`}>
        <div
          role="meter"
          aria-label="Burst spend this month against the cap"
          aria-valuemin={0}
          aria-valuemax={capUsd}
          aria-valuenow={Math.min(spentUsd, capUsd)}
          className="bg-muted mt-2 h-1.5 w-full overflow-hidden rounded-full"
        >
          <div
            className={cn(
              'h-full rounded-full',
              share >= 0.9 ? 'bg-destructive' : 'bg-primary',
            )}
            style={{ width: `${share * 100}%` }}
          />
        </div>
      </Kpi>
    </div>
  )
}

function Kpi({
  label,
  value,
  children,
}: {
  label: string
  value: string
  children?: React.ReactNode
}) {
  return (
    <div className="bg-panel rounded-lg border px-4 py-3">
      <div className="text-muted-foreground text-xs">{label}</div>
      <div className="mt-1 text-lg font-semibold tabular-nums">{value}</div>
      {children}
    </div>
  )
}

function MachinesSection({ machines }: { machines: Machine[] }) {
  const listed = machines.filter((m) => m.kind !== 'unused')
  return (
    <SettingsSection
      title="Machines"
      description="New threads go to the main and always-on machines first, then to a burst machine."
    >
      {listed.map((m) => (
        <MachineRow key={m.id} machine={m} />
      ))}
    </SettingsSection>
  )
}

function MachineRow({ machine: m }: { machine: Machine }) {
  const state = STATE[m.state] ?? { status: m.state, label: m.state }
  return (
    <SettingsRow label={`Machine ${m.n}`}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="font-medium">{KIND[m.kind] ?? m.kind}</span>
        <StatusBadge status={state.status} label={state.label} />
        <span className="text-muted-foreground tabular-nums">
          {m.threads === 1 ? '1 thread' : `${m.threads} threads`}
          {m.kind === 'burst'
            ? ` · ${number.format(m.minutes)} min · ${usd(m.spentUsd)}`
            : null}
        </span>
      </div>
    </SettingsRow>
  )
}

function SettingsPanel({ status }: { status: MachinesStatus }) {
  const org = useOrg()
  const { user } = useAuth()
  const canManage = user?.capabilities?.manageMembers !== false
  const queryClient = useQueryClient()
  const { creditsRemainingCents } = useCreditState()
  const settings: MachinesSettings = {
    alwaysOn: status.settings.alwaysOn,
    burst: status.settings.burst,
    capUsd: status.settings.capUsd,
  }
  const [alwaysOnDraft, setAlwaysOnDraft] = useState<string | null>(null)
  const [capDraft, setCapDraft] = useState<string | null>(null)
  const [refused, setRefused] = useState<string | null>(null)
  // What Save would charge, shown to confirm before the always-on count is bought.
  const [confirming, setConfirming] = useState<AlwaysOnPreview | null>(null)
  const preview = useMutation({
    mutationFn: previewAlwaysOn,
    onSuccess: (p) => {
      setRefused(null)
      setConfirming(p)
    },
    onError: (error) =>
      notifyError("Couldn't get the price of always-on machines.", error),
  })
  const save = useMutation({
    mutationFn: putMachinesSettings,
    onSuccess: (next) => {
      queryClient.setQueryData(
        machinesKeys.status(org),
        (old: MachinesStatus | undefined) =>
          old ? { ...old, settings: { ...old.settings, ...next } } : old,
      )
      void queryClient.invalidateQueries({ queryKey: machinesKeys.status(org) })
      setAlwaysOnDraft(null)
      setCapDraft(null)
      setRefused(null)
      setConfirming(null)
    },
    onError: (error) => {
      setConfirming(null)
      if (error instanceof ApiError && error.status === 402)
        setRefused(error.message)
      else notifyError("Couldn't save the machine settings.", error)
    },
  })
  const disabled = !canManage || save.isPending || preview.isPending
  const change = (patch: Partial<MachinesSettings>) =>
    save.mutate({ ...settings, ...patch })

  const alwaysOnText = alwaysOnDraft ?? String(settings.alwaysOn)
  const alwaysOn = parseAlwaysOn(alwaysOnText)
  const alwaysOnChanged =
    alwaysOnDraft !== null && alwaysOn !== settings.alwaysOn
  const capText = capDraft ?? String(settings.capUsd)
  const cap = parseCap(capText)
  const capChanged = capDraft !== null && cap !== settings.capUsd
  const { alwaysOnMonthlyUsd, burstMinuteUsd } = status.prices
  const noCredits = settings.burst > 0 && (creditsRemainingCents ?? 0) <= 0

  return (
    <SettingsSection
      title="Settings"
      description="Always-on machines never sleep. Burst machines wake when every awake machine is full, and sleep when idle."
    >
      <SettingsRow
        label="Always-on machines"
        htmlFor="machines-always-on"
        action={
          alwaysOnChanged ? (
            <Button
              size="sm"
              disabled={alwaysOn === null || disabled}
              onClick={() => alwaysOn !== null && preview.mutate(alwaysOn)}
            >
              Save
            </Button>
          ) : null
        }
      >
        <div className="flex flex-wrap items-center gap-2">
          <Input
            id="machines-always-on"
            inputMode="numeric"
            className="h-8 w-20"
            value={alwaysOnText}
            disabled={disabled}
            aria-invalid={alwaysOn === null}
            onChange={(e) => setAlwaysOnDraft(e.target.value)}
          />
          <span className="text-muted-foreground">
            beyond the main one, {usd(alwaysOnMonthlyUsd)} a month each
          </span>
        </div>
        <ConfirmDialog
          open={confirming !== null}
          onOpenChange={(open) => !open && setConfirming(null)}
          pending={save.isPending}
          {...(confirming ? alwaysOnConfirmText(confirming) : { title: '' })}
          onConfirm={() => confirming && change({ alwaysOn: confirming.count })}
        />
        {refused ? (
          <p role="alert" className="text-destructive mt-1.5">
            {refused}{' '}
            <Link to={billingActionHref('credits')} className="underline">
              Billing
            </Link>
          </p>
        ) : null}
      </SettingsRow>
      <SettingsRow label="Burst machines">
        <ToggleGroup
          type="single"
          variant="outline"
          size="sm"
          spacing={0}
          aria-label="Up to this many burst machines"
          value={String(settings.burst)}
          disabled={disabled}
          onValueChange={(v) => v && change({ burst: Number(v) })}
        >
          {BURST_CHOICES.map((n) => (
            <ToggleGroupItem key={n} value={String(n)} className="px-3">
              {n === 0 ? 'Off' : n}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
        <p className="text-muted-foreground mt-1.5">
          {formatCiUsd(burstMinuteUsd * 100)} per machine-minute while awake,
          from your credits.
        </p>
      </SettingsRow>
      <SettingsRow
        label="Monthly cap"
        htmlFor="machines-cap"
        action={
          capChanged ? (
            <Button
              size="sm"
              disabled={cap === null || disabled}
              onClick={() => cap !== null && change({ capUsd: cap })}
            >
              Save
            </Button>
          ) : null
        }
      >
        <div className="flex items-center gap-2">
          <span className="text-muted-foreground">$</span>
          <Input
            id="machines-cap"
            inputMode="numeric"
            className="h-8 w-28"
            value={capText}
            disabled={disabled || settings.burst === 0}
            aria-invalid={cap === null}
            onChange={(e) => setCapDraft(e.target.value)}
          />
          <span className="text-muted-foreground">
            of burst a month, then no more wake
          </span>
        </div>
      </SettingsRow>
      {noCredits ? (
        <SettingsRow
          action={
            <SettingsAction asChild>
              <Link to={billingActionHref('credits')}>Billing</Link>
            </SettingsAction>
          }
        >
          <p className="text-destructive">
            You have no credits, so burst machines won't wake. Add credits to
            use them.
          </p>
        </SettingsRow>
      ) : null}
      {!canManage ? (
        <SettingsRow>
          <p className="text-muted-foreground">
            Only an organization admin can change these.
          </p>
        </SettingsRow>
      ) : null}
    </SettingsSection>
  )
}
