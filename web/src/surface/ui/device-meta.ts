import type { ResultRow } from '@opencomputer/sdk/computer'

// What a device result carries (DevicePanel.tsx shows it).

/** A device result's meta, as the tool writes it (DeviceMeta there). */
export interface DeviceMeta {
  provider?: string
  platform?: 'ios' | 'android' | 'macos'
  /** iOS: the simulator model (iphone, ipad, watch, iphone-duo…) and its major iOS version. */
  model?: string
  osVersion?: string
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

/** What each iOS simulator model is called (the device tool's MODELS). */
export const MODEL_NAME: Record<string, string> = {
  iphone: 'iPhone 16 Pro',
  'iphone-se': 'iPhone SE',
  'iphone-17e': 'iPhone 17e',
  'iphone-16-pro-max': 'iPhone 16 Pro Max',
  'ipad-pro-13': 'iPad Pro 13-inch',
  'iphone-duo': 'iPhone Duo',
  ipad: 'iPad Pro 11-inch',
  watch: 'Apple Watch',
}

/** What a device is called: its model on iOS, else its platform's name. */
export const deviceName = (m: DeviceMeta): string | undefined =>
  (m.model && MODEL_NAME[m.model]) || (m.platform && PLATFORM_NAME[m.platform])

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
