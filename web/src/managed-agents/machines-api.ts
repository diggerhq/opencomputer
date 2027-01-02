import { z } from 'zod'
import { apiFetch } from '@/api/client'
import { formatCiUsd } from '@/lib/ci'

// An organization's machines (serverless-agents-ws work 224, design 036): the
// first machine, always-on machines (flat monthly) and burst machines (per
// minute from prepaid credits, up to the cap). `GET /managed-agents/computer/machines`
// (blue http/api/machines-status.ts) reads them; the settings ride on the
// organization's settings PATCH as `machines`. The preview mock is
// src/api/mock-machines.ts.

export const BURST_CHOICES = [0, 1, 2, 4, 8] as const
export const MAX_ALWAYS_ON = 16

/** A whole number from 0 to MAX_ALWAYS_ON, or null. */
export function parseAlwaysOn(value: string): number | null {
  if (!/^\d+$/.test(value.trim())) return null
  const n = Number(value.trim())
  return n <= MAX_ALWAYS_ON ? n : null
}

export const machinesSettingsSchema = z.looseObject({
  /** Always-on machines beyond the first. */
  alwaysOn: z.number(),
  /** Burst machines that may wake when every awake machine is full. */
  burst: z.number(),
  /** The month's burst spend at which no more wake, in dollars. */
  capUsd: z.number(),
})
export type MachinesSettings = Pick<
  z.infer<typeof machinesSettingsSchema>,
  'alwaysOn' | 'burst' | 'capUsd'
>

// Kinds and states are strings, so a new server value never fails validation.
const machineSchema = z.looseObject({
  id: z.string(),
  n: z.number(),
  /** `main`, `alwaysOn`, `burst`, or `unused` (a burst slot above the limit). */
  kind: z.string(),
  /** `awake`, `waking`, `asleep`. */
  state: z.string(),
  threads: z.number(),
  minutes: z.number(),
  spentUsd: z.number(),
})
export type Machine = z.infer<typeof machineSchema>

export const machinesStatusSchema = z.looseObject({
  machines: z.array(machineSchema),
  /** This calendar month's burst minutes and spend. */
  usage: z.looseObject({
    since: z.string(),
    minutes: z.number(),
    spentUsd: z.number(),
    capUsd: z.number(),
  }),
  settings: machinesSettingsSchema,
  prices: z.looseObject({
    alwaysOnMonthlyUsd: z.number(),
    burstMinuteUsd: z.number(),
  }),
})
export type MachinesStatus = z.infer<typeof machinesStatusSchema>

const orgSettingsSchema = z.looseObject({
  settings: z.looseObject({ machines: machinesSettingsSchema.optional() }),
})

export function getMachines() {
  return apiFetch(
    '/managed-agents/computer/machines',
    undefined,
    machinesStatusSchema,
    '/api',
  )
}

/**
 * Admins only. Sends the whole object so the server never merges halves. A
 * new always-on count is charged first: a 402 `payment_required` names why
 * (`no_payment_method`, `halted`).
 */
export async function putMachinesSettings(
  machines: MachinesSettings,
): Promise<MachinesSettings> {
  const r = await apiFetch(
    '/managed-agents/computer/settings',
    { method: 'PATCH', body: JSON.stringify({ machines }) },
    orgSettingsSchema,
    '/api',
  )
  return r.settings.machines ?? machines
}

export const alwaysOnPreviewSchema = z.looseObject({
  count: z.number(),
  /** Always-on machines paid for now. */
  paid: z.number(),
  /** Charged to the card now, prorated to `renewsAt`; negative is a credit. */
  nowUsd: z.number(),
  /** Charged each month from `renewsAt`, for `count` machines. */
  monthlyUsd: z.number(),
  renewsAt: z.string().nullable(),
})
export type AlwaysOnPreview = z.infer<typeof alwaysOnPreviewSchema>

/** Admins only. What saving `count` always-on machines would charge; charges nothing. */
export async function previewAlwaysOn(count: number): Promise<AlwaysOnPreview> {
  const r = await apiFetch(
    `/managed-agents/computer/machines/always-on-preview?count=${count}`,
    undefined,
    z.looseObject({ preview: alwaysOnPreviewSchema }),
    '/api',
  )
  return r.preview
}

export const machinesKeys = {
  status: (org: string) => ['machines', org, 'status'] as const,
}

const renewal = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  day: 'numeric',
  timeZone: 'UTC',
})
const usd = (dollars: number) => formatCiUsd(dollars * 100)
const machinesText = (n: number) => (n === 1 ? '1 machine' : `${n} machines`)

/** What the confirm step says for a previewed always-on change. */
export function alwaysOnConfirmText(p: AlwaysOnPreview): {
  title: string
  description: string
  confirmLabel: string
} {
  const until = p.renewsAt ? renewal.format(new Date(p.renewsAt)) : null
  const then = until ? `From ${until}` : 'Then'
  const monthly = `${then}, ${usd(p.monthlyUsd)} a month for ${machinesText(p.count)}.`
  if (p.count === 0)
    return {
      title: 'Stop always-on machines?',
      description: `Nothing is charged or credited now: what you paid covers ${until ? `until ${until}` : 'this period'}, and nothing is charged after that.`,
      confirmLabel: 'Stop',
    }
  if (p.count > p.paid)
    return {
      title: `Buy ${p.count - p.paid === 1 ? 'an always-on machine' : `${p.count - p.paid} always-on machines`}?`,
      description: `${usd(p.nowUsd)} will be charged to your card now, for the rest of this period${until ? ` (to ${until})` : ''}. ${monthly}`,
      confirmLabel: `Pay ${usd(p.nowUsd)}`,
    }
  return {
    title: `Go down to ${p.count} always-on ${p.count === 1 ? 'machine' : 'machines'}?`,
    description: `${usd(Math.abs(p.nowUsd))} will be credited for the rest of this period${until ? ` (to ${until})` : ''}. ${monthly}`,
    confirmLabel: 'Confirm',
  }
}
