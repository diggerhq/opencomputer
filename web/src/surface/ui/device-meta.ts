import type { ResultRow } from '@opencomputer/sdk/computer'

// What a device result carries (DevicePanel.tsx shows it).

/** A device result's meta, as the tool writes it (DeviceMeta there). */
export interface DeviceMeta {
  provider?: string
  platform?: 'ios' | 'android' | 'macos'
  state?: 'ready' | 'ended'
  startedAt?: number
  endedAt?: number
  app?: {
    name?: string
    bundleId?: string
    version?: string
    branch?: string
    commit?: string
    buildSeconds?: number
    note?: string
  }
  stream?: { url: string; token: string }
}

export const deviceMeta = (r: ResultRow): DeviceMeta => r.meta ?? {}

/** What each platform's device is called. */
export const PLATFORM_NAME = { ios: 'iPhone', android: 'Android', macos: 'Mac' }

/** A thread's live devices, the latest started first. */
export function liveDevices(results: ResultRow[]): ResultRow[] {
  return results
    .filter((r) => r.type === 'device' && deviceMeta(r).state === 'ready')
    .reverse()
    .sort(
      (a, b) => (deviceMeta(b).startedAt ?? 0) - (deviceMeta(a).startedAt ?? 0),
    )
}

/** The device to show of a thread's results: the live one started last, else the last. */
export function deviceOf(results: ResultRow[]): ResultRow | undefined {
  const all = results.filter((r) => r.type === 'device')
  return liveDevices(results)[0] ?? all[all.length - 1]
}
