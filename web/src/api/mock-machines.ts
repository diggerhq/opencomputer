// Preview data for the Machines tab (serverless-agents-ws work 224). `?machines=`
// picks a scenario: busy (default; one always-on and two burst machines, one
// waking, spend near the cap), quiet (only the first machine, asleep extras
// off), nocard (buying an always-on machine is refused for want of a card).

import { ApiError } from './errors'

const STATUS = '/managed-agents/computer/machines'
const SETTINGS = '/managed-agents/computer/settings'
const PREVIEW = '/managed-agents/computer/machines/always-on-preview'

function scenario() {
  return typeof window === 'undefined'
    ? 'busy'
    : (new URLSearchParams(window.location.search).get('machines') ?? 'busy')
}

type Settings = { alwaysOn: number; burst: number; capUsd: number }
let saved: Settings | null = null

const settings = (): Settings =>
  saved ??
  (scenario() === 'quiet'
    ? { alwaysOn: 0, burst: 2, capUsd: 50 }
    : { alwaysOn: 1, burst: 2, capUsd: 50 })

function status() {
  const s = settings()
  const quiet = scenario() === 'quiet'
  const machines = [
    {
      id: 'org_acme',
      n: 1,
      kind: 'main',
      state: 'awake',
      threads: quiet ? 2 : 6,
      minutes: 0,
      spentUsd: 0,
    },
  ]
  let n = 2
  for (let i = 0; i < s.alwaysOn; i++, n++)
    machines.push({
      id: `mc_always${i}`,
      n,
      kind: 'alwaysOn',
      state: 'awake',
      threads: 5,
      minutes: 0,
      spentUsd: 0,
    })
  const burst = quiet
    ? []
    : [
        { state: 'awake', threads: 4, minutes: 812, spentUsd: 24.36 },
        { state: 'waking', threads: 0, minutes: 540, spentUsd: 16.2 },
      ]
  for (let i = 0; i < s.burst; i++, n++) {
    const b = burst[i] ?? {
      state: 'asleep',
      threads: 0,
      minutes: 0,
      spentUsd: 0,
    }
    machines.push({ id: `mc_burst${i}`, n, kind: 'burst', ...b })
  }
  const minutes = machines.reduce((sum, m) => sum + m.minutes, 0)
  const spentUsd = machines.reduce((sum, m) => sum + m.spentUsd, 0)
  return {
    machines,
    usage: {
      since: new Date(
        Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1),
      ).toISOString(),
      minutes,
      spentUsd,
      capUsd: s.capUsd,
    },
    settings: s,
    prices: { alwaysOnMonthlyUsd: 600, burstMinuteUsd: 0.03 },
  }
}

// Returns undefined for what it does not serve: the status, and a settings
// PATCH that carries `machines`.
export function machinesMock(
  path: string,
  method: string,
  input: unknown,
): unknown {
  const [pathname] = path.split('?')
  if (pathname === STATUS) return method === 'GET' ? status() : undefined
  if (pathname === PREVIEW && method === 'GET') {
    // A period that renews in 27 days of 30, as Autumn prorates it.
    const count = Number(new URLSearchParams(path.split('?')[1]).get('count'))
    const paid = settings().alwaysOn
    const renewsAt = new Date(Date.now() + 27 * 86_400_000)
    return {
      preview: {
        count,
        paid,
        nowUsd:
          count === 0 ? 0 : Math.round((count - paid) * 600 * 0.9 * 100) / 100,
        monthlyUsd: count * 600,
        renewsAt: renewsAt.toISOString(),
      },
    }
  }
  if (pathname !== SETTINGS || method !== 'PATCH') return undefined
  const body = JSON.parse(typeof input === 'string' ? input : '{}') as {
    machines?: Settings
  }
  if (!body.machines) return undefined
  if (scenario() === 'nocard' && body.machines.alwaysOn !== settings().alwaysOn)
    throw new ApiError(
      'Add a card on the billing page to buy always-on machines.',
      402,
      'payment_required',
      {
        field: 'machines.alwaysOn',
        reason: 'no_payment_method',
        paid: settings().alwaysOn,
      },
    )
  saved = body.machines
  return { settings: { apiAccessDefault: 'owner', machines: saved } }
}
