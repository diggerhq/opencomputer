import { lazy, Suspense, useState } from 'react'
import type { ResultRow } from '@opencomputer/sdk/computer'
import { cn } from '@/lib/utils'
import { useSurface } from '../hooks'
import { resultTitle } from './result-text'

// A thread's Device tab (native-apps-ws work 002): the simulator or emulator
// the agent builds and tests on (the `device` tool, computer/src/runner/device.ts),
// live and drivable, then what runs on it and the captures the agent sent.
// A device is ephemeral: once it ends, the tab says so and keeps the details.

const DeviceScreen = lazy(() => import('./DeviceScreen'))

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

export const deviceMeta = (r: ResultRow): DeviceMeta =>
  (r.meta ?? {}) as DeviceMeta

/** The device to show of a thread's results: the live one, else the last. */
export function deviceOf(results: ResultRow[]): ResultRow | undefined {
  const all = results.filter((r) => r.type === 'device').reverse()
  return all.find((r) => deviceMeta(r).state === 'ready') ?? all[0]
}

const PLATFORM = { ios: 'iOS simulator', android: 'Android emulator' }
const MEDIA = /\.(mp4|mov|webm|gif|png|jpe?g)$/i

const since = (t: number) => {
  const m = Math.round((Date.now() - t) / 60_000)
  return m < 1
    ? 'just now'
    : m < 60
      ? `${m} min ago`
      : `${Math.round(m / 60)} h ago`
}

export function DevicePanel({
  device,
  results,
}: {
  device: ResultRow
  results: ResultRow[]
}) {
  const surface = useSurface()
  const m = deviceMeta(device)
  // The stream said the instance is gone before the agent did.
  const [gone, setGone] = useState<string | null>(null)
  const live = m.state === 'ready' && !!m.stream && gone !== device.ref
  const a = m.app ?? {}
  const captures = results.filter(
    (r) => (r.type === 'file' || r.type === 'document') && MEDIA.test(r.ref),
  )
  const rows: [string, React.ReactNode][] = [
    ['App', a.name],
    ['Bundle', a.bundleId && <code>{a.bundleId}</code>],
    ['Version', a.version],
    ['Branch', a.branch && <code>{a.branch}</code>],
    ['Commit', a.commit && <code>{a.commit.slice(0, 10)}</code>],
    [
      'Build',
      a.buildSeconds !== undefined && `${Math.round(a.buildSeconds)} s`,
    ],
    ['Device', m.platform && PLATFORM[m.platform]],
    [
      live ? 'Started' : 'Ended',
      live ? m.startedAt && since(m.startedAt) : m.endedAt && since(m.endedAt),
    ],
    ['Instance', <code key="id">{device.ref}</code>],
  ]

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      <div
        className={cn(
          'relative flex flex-none items-center justify-center border-b',
          live ? 'h-[min(70vh,44rem)] p-3' : 'h-40',
        )}
        data-device={live ? 'live' : 'ended'}
      >
        {live ? (
          <Suspense
            fallback={
              <p className="text-muted-foreground text-sm">Connecting…</p>
            }
          >
            <DeviceScreen
              key={device.ref}
              url={m.stream!.url}
              token={m.stream!.token}
              onEnded={() => setGone(device.ref)}
            />
          </Suspense>
        ) : (
          <p className="text-muted-foreground max-w-64 text-center text-sm">
            The device ended. Ask the agent to start it again: it rebuilds from
            the branch.
          </p>
        )}
      </div>
      <div className="flex flex-col gap-4 px-4 py-3 text-sm">
        <div className="flex items-center gap-2">
          <span
            className={cn(
              'size-2 rounded-full',
              live ? 'bg-[var(--live)]' : 'bg-muted-foreground/40',
            )}
          />
          <span className="font-medium">{resultTitle(device)}</span>
          <span className="text-muted-foreground">
            {live ? 'Live' : 'Ended'}
          </span>
        </div>
        {a.note && <p className="text-muted-foreground">{a.note}</p>}
        <dl className="grid grid-cols-[6rem_1fr] gap-x-3 gap-y-1.5">
          {rows
            .filter(([, v]) => v)
            .map(([k, v]) => (
              <div key={k} className="contents">
                <dt className="text-muted-foreground">{k}</dt>
                <dd className="min-w-0 truncate select-text">{v}</dd>
              </div>
            ))}
        </dl>
        {captures.length > 0 && (
          <div className="flex flex-col gap-1">
            <span className="text-muted-foreground">Captures</span>
            {captures.map((r) => (
              <button
                key={r.id}
                type="button"
                className="hover:text-foreground text-muted-foreground truncate text-left underline-offset-2 hover:underline"
                onClick={() => surface.openResult(r)}
              >
                {resultTitle(r)}
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
