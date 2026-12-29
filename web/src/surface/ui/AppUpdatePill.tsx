import { Pressable } from '@/components/ui/pressable'
import { useEffect, useState } from 'react'
import { cn } from '@/lib/utils'
import { useSurface } from '../hooks'
import type { AppUpdate } from '../host'

// A newer desktop app is ready (work 186): one small bright pill that restarts
// into it and says how far behind this one is. The shell never restarts
// unasked, so it stays until the update is in; quitting installs it too.
export function AppUpdatePill({ className }: { className?: string }) {
  const { host } = useSurface()
  const [update, setUpdate] = useState<AppUpdate | null>(null)
  const [going, setGoing] = useState(false)
  useEffect(
    () =>
      host.appUpdate?.on((u) => {
        setUpdate(u)
        setGoing(false)
      }),
    [host],
  )
  if (!update) return null
  const restart = update.by === 'restart'
  const behind = update.behind ?? 0
  return (
    <Pressable
      type="button"
      title={`Version ${update.version}`}
      className={cn(
        'bg-ring text-background focus-visible:ring-ring focus-visible:ring-offset-background text-meta flex h-7 flex-none items-center rounded-full px-3 font-medium whitespace-nowrap transition-opacity select-none hover:opacity-90 focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:outline-none disabled:opacity-60',
        className,
      )}
      disabled={going}
      onClick={() => {
        if (restart) setGoing(true)
        host.appUpdate?.install()
      }}
    >
      {going
        ? 'Restarting…'
        : `${restart ? 'Restart to update' : 'Download update'}${behind > 1 ? ` · ${behind} behind` : ''}`}
    </Pressable>
  )
}
