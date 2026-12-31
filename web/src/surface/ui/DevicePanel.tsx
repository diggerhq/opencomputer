import { lazy, Suspense, useState } from 'react'
import type { ResultRow } from '@opencomputer/sdk/computer'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Pressable } from '@/components/ui/pressable'
import { cn } from '@/lib/utils'
import { useSurface } from '../hooks'
import { resultTitle } from './result-text'
import { deviceMeta, deviceName, liveDevices, MODEL_NAME } from './device-meta'

// A thread's Device tab (native-apps-ws work 002): the simulator or emulator
// or macOS virtual machine the agent builds and tests on (the `device` tool,
// computer/src/runner/device.ts), live and drivable (a Mac in a MacBook frame), then what runs on it and the captures the agent sent.
// A device is ephemeral: once it ends, the tab says so and keeps the details.
// Stop ends it now (it bills by the minute); the result is marked ended.
// With several live (an iPhone and a Mac), it shows the one started last and
// lets the person switch.

const DeviceScreen = lazy(() => import('./DeviceScreen'))

const PLATFORM = {
  ios: 'iOS simulator',
  android: 'Android emulator',
  macos: 'Mac (macOS virtual machine)',
}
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
  device: latest,
  results,
}: {
  device: ResultRow
  results: ResultRow[]
}) {
  const surface = useSurface()
  // The live device the person switched to, while `latest` is the same.
  const [pick, setPick] = useState<{ over: string; id: string } | null>(null)
  const lives = liveDevices(results)
  const device =
    (pick?.over === latest.id && lives.find((r) => r.id === pick.id)) || latest
  const m = deviceMeta(device)
  // The stream said the instance is gone before the agent did.
  const [gone, setGone] = useState<string | null>(null)
  const [stopping, setStopping] = useState(false)
  const live = m.state === 'ready' && !!m.stream && gone !== device.ref
  const a = m.app ?? {}
  const captures = results.filter(
    (r) => (r.type === 'file' || r.type === 'document') && MEDIA.test(r.ref),
  )
  const rows: [
    string,
    React.ReactElement | string | number | false | undefined,
  ][] = [
    ['App', a.name],
    ['Bundle', a.bundleId && <code>{a.bundleId}</code>],
    ['Version', a.version],
    ['Branch', a.branch && <code>{a.branch}</code>],
    ['Commit', a.commit && <code>{a.commit.slice(0, 10)}</code>],
    [
      'Build',
      a.buildSeconds !== undefined && `${Math.round(a.buildSeconds)} s`,
    ],
    [
      'Device',
      m.platform &&
        [
          PLATFORM[m.platform],
          m.model && MODEL_NAME[m.model],
          m.osVersion &&
            `${m.model === 'watch' ? 'watchOS' : 'iOS'} ${m.osVersion}`,
        ]
          .filter(Boolean)
          .join(' · '),
    ],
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
          !live
            ? 'h-40'
            : m.platform === 'macos'
              ? 'aspect-[16/11] max-h-[70vh] p-3'
              : 'h-[min(70vh,44rem)] p-3',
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
      <div className="flex flex-col gap-4 px-4 py-3 text-sm phone:pb-[max(0.75rem,env(safe-area-inset-bottom))]">
        {lives.length > 1 && (
          <div className="flex gap-1" data-device-switch>
            {lives.map((r) => {
              const dm = deviceMeta(r)
              return (
                <Button
                  key={r.id}
                  variant={r.id === device.id ? 'secondary' : 'ghost'}
                  size="xs"
                  onClick={() => setPick({ over: latest.id, id: r.id })}
                >
                  {deviceName(dm) || r.ref}
                </Button>
              )
            })}
          </div>
        )}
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
          {live && (
            <Button
              variant="secondary"
              size="xs"
              className="ml-auto"
              disabled={stopping}
              title="End this device now; ask the agent to start it again"
              onClick={() => {
                setStopping(true)
                void surface
                  .stopDevice(device.id)
                  .then((ok) => ok && setGone(device.ref))
                  .finally(() => setStopping(false))
              }}
            >
              {stopping ? 'Stopping…' : 'Stop'}
            </Button>
          )}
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
              <Pressable
                key={r.id}
                type="button"
                className="hover:text-foreground text-muted-foreground truncate text-left underline-offset-2 hover:underline"
                onClick={() => void surface.openResult(r)}
              >
                {resultTitle(r)}
              </Pressable>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

/** The Device tab's label: devices are in beta. */
export function DeviceLabel() {
  return (
    <>
      Device
      <Badge
        variant="outline"
        className="text-muted-foreground text-3xs h-4 px-1.5 font-normal"
      >
        Beta
      </Badge>
    </>
  )
}
