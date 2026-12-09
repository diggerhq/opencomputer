import type { ResultRow } from '@opencomputer/sdk/computer'

// What a device result carries (DevicePanel.tsx shows it).

/** A device result's meta, as the tool writes it (DeviceMeta there). */
export interface DeviceMeta {
  provider?: string
  platform?: 'ios' | 'android'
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

/** The device to show of a thread's results: the live one, else the last. */
export function deviceOf(results: ResultRow[]): ResultRow | undefined {
  const all = results.filter((r) => r.type === 'device').reverse()
  return all.find((r) => deviceMeta(r).state === 'ready') ?? all[0]
}
