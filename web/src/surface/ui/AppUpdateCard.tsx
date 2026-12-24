import { useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { useSurface } from '../hooks'
import type { AppUpdate } from '../host'
import { missing } from './app-update'

// A newer desktop app is ready (work 186): what the person is missing, and the
// button that installs it. The shell restarts into it by itself once no one is
// using the app, so this is for someone who is, and it stays until it is in.

// `bar`: a line under the page, while the list is hidden. It takes its own
// room, so it never covers the composer.
export function AppUpdateCard({ bar = false }: { bar?: boolean }) {
  const { host } = useSurface()
  const [update, setUpdate] = useState<AppUpdate | null>(null)
  const [going, setGoing] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  useEffect(
    () =>
      host.appUpdate?.on((u) => {
        setUpdate(u)
        setNow(Date.now())
        setGoing(false)
      }),
    [host],
  )
  // It may stay for days in an app that is never left.
  useEffect(() => {
    const hourly = setInterval(() => setNow(Date.now()), 3_600_000)
    return () => clearInterval(hourly)
  }, [])
  if (!update) return null
  const restart = update.by === 'restart'
  return (
    <div
      role="status"
      className={cn(
        'border-primary/30 bg-card flex-none border select-none',
        bar
          ? 'flex items-center gap-2 border-x-0 border-b-0 px-3 py-2'
          : 'shadow-control mx-2 mb-2 rounded-lg p-3',
      )}
    >
      <div className="text-strong flex items-center gap-2 font-medium">
        <span className="bg-primary size-2 rounded-full" aria-hidden />
        {restart ? 'Update ready' : 'Update available'}
      </div>
      <p className={cn('text-muted-foreground text-meta', !bar && 'mt-0.5')}>
        {missing(update, now)}
      </p>
      <Button
        size="sm"
        className={bar ? 'ml-auto' : 'mt-2.5 w-full'}
        disabled={going}
        onClick={() => {
          if (restart) setGoing(true)
          host.appUpdate?.install()
        }}
      >
        {!restart ? 'Download' : going ? 'Restarting…' : 'Restart to update'}
      </Button>
    </div>
  )
}
