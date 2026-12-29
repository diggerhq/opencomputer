import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { CircleAlert } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { useSurface } from '../hooks'
import { subscriptionNotice } from '../store/subscription'

const KEY = 'oc.subscription-notice'

// Over the box a person's own messages go in, in every app: their Claude or ChatGPT plan stopped
// serving their threads, what runs them meanwhile, and where to change it.
export function SubscriptionNotice({ className }: { className?: string }) {
  const surface = useSurface()
  const [hidden, setHidden] = useState(() => localStorage.getItem(KEY))
  const { data, dataUpdatedAt } = useQuery({
    queryKey: ['surface', surface.me, 'subscription'],
    queryFn: () => surface.subscription(),
    staleTime: 30_000,
    refetchInterval: 2 * 60_000,
    // Back from the page where they changed it.
    refetchOnWindowFocus: true,
  })
  const notice = subscriptionNotice(data, new Date(dataUpdatedAt))
  if (!notice || notice.key === hidden) return null
  const connections = surface.host.connections
  return (
    <div role="status" className={cn('text-meta mb-2 flex flex-none flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border py-1.5 pr-1.5 pl-3', className)}>
      <CircleAlert aria-hidden className="text-status-pending size-4 flex-none" />
      <p className="text-muted-foreground min-w-0 flex-1 basis-60 text-pretty">{notice.text}</p>
      <span className="ml-auto flex flex-none gap-1">
        <Button
          size="xs"
          variant="ghost"
          onClick={() => {
            localStorage.setItem(KEY, notice.key)
            setHidden(notice.key)
          }}
        >
          Dismiss
        </Button>
        {connections && (
          <Button size="xs" variant="secondary" onClick={() => surface.openExternal(connections)}>
            {notice.action}
          </Button>
        )}
      </span>
    </div>
  )
}
