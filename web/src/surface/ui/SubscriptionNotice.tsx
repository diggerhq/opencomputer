import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ArrowRightLeft, CircleAlert, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { useSurface } from '../hooks'
import { subscriptionNotice } from '../store/subscription'

const KEY = 'oc.subscription-notice'

// Over the box a person's own messages go in, in every app: their Claude or ChatGPT plan stopped
// serving their threads, what runs them meanwhile, and where to change it.
export function SubscriptionNotice({ className }: { className?: string }) {
  const surface = useSurface()
  const key = `${KEY}.${surface.me}`
  const [hidden, setHidden] = useState(() => localStorage.getItem(key))
  const { data, dataUpdatedAt } = useQuery({
    queryKey: ['surface', surface.me, 'subscription'],
    queryFn: () => surface.subscription(),
    staleTime: 30_000,
    refetchInterval: (query) => {
      const reset = query.state.data?.limitedUntil
      const remaining = reset ? Date.parse(reset) - Date.now() : 0
      return remaining > 0 ? Math.min(remaining + 500, 120_000) : 120_000
    },
    // Back from the page where they changed it.
    refetchOnWindowFocus: true,
  })
  const notice = subscriptionNotice(data, new Date(dataUpdatedAt))
  if (!notice || notice.key === hidden) return null
  const connections = surface.host.connections
  const switched = data?.fallback === 'personal' && data.health === 'limited'
  return (
    <div role="status" className={cn('text-meta mb-2 flex flex-none flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border py-1.5 pr-1.5 pl-3', className)}>
      {switched ? <ArrowRightLeft aria-hidden className="text-muted-foreground size-4 flex-none" /> : <CircleAlert aria-hidden className="text-status-pending size-4 flex-none" />}
      <p className="text-muted-foreground min-w-0 flex-1 basis-44 text-pretty wrap-anywhere">{notice.text}</p>
      <span className="ml-auto flex flex-none items-center gap-1">
        {connections && (
          <Button size="xs" variant="secondary" onClick={() => surface.openExternal(`${connections}${connections.includes('?') ? '&' : '?'}section=models`)}>
            {notice.action}
          </Button>
        )}
        <Button
          aria-label="Dismiss subscription notice"
          size="icon-sm"
          variant="ghost"
          onClick={() => {
            localStorage.setItem(key, notice.key)
            setHidden(notice.key)
          }}
        >
          <X aria-hidden />
        </Button>
      </span>
    </div>
  )
}
