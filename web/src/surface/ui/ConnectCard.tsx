import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Loader2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { notifyError } from '@/lib/errors'
import { launchAuthorizationWindow } from '@/managed-agents/authorization-window'
import { computerQueryKey, getComputer } from '@/managed-agents/computer-api'
import { addManagedGitHubConnection } from '@/managed-agents/api'
import { useS, useSurface } from '../hooks'
import { PLAN_REFUSAL } from '../store/failure-text'

// Asked here, in the thread, when GitHub is not connected. Not a trip to
// settings. Dismissed for this view; the next thread asks again.
export function ConnectCard({ sid }: { sid: string }) {
  const surface = useSurface()
  const [hidden, setHidden] = useState(false)
  const [starting, setStarting] = useState(false)
  const plan = useS(
    (s) =>
      Object.values(s.sendFailures).some(
        (f) => f.sessionId === sid && f.code === PLAN_REFUSAL,
      ) ||
      (s.rows.session.get(sid)?.inbox.some((i) => i.error === PLAN_REFUSAL) ??
        false),
  )
  const computer = useQuery({
    queryKey: computerQueryKey,
    queryFn: getComputer,
    enabled: surface.host.platform === 'web',
    staleTime: 30_000,
    retry: false,
  })
  // A missing model plan is the blocker. GitHub is a later step, not this one.
  if (plan || hidden || computer.data?.github.connected !== false) return null
  return (
    <div
      role="status"
      data-connect-card=""
      className="border-border bg-card mx-[max(1rem,calc(50%-22.5rem))] mb-2 rounded-lg border px-4 py-3"
    >
      <p className="text-sm font-medium">Connect GitHub to continue</p>
      <p className="text-muted-foreground mt-1 text-sm leading-6">
        This thread can open a pull request once GitHub is connected for the
        organization. You stay here.
      </p>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          className="min-h-11"
          disabled={starting}
          onClick={() => {
            setStarting(true)
            void launchAuthorizationWindow(() =>
              addManagedGitHubConnection('install'),
            )
              .catch((error: unknown) =>
                notifyError("Couldn't start the GitHub installation.", error),
              )
              .finally(() => setStarting(false))
          }}
        >
          {starting ? <Loader2 className="size-4 animate-spin" /> : null}
          Connect GitHub
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="min-h-11"
          onClick={() => setHidden(true)}
        >
          Not now
        </Button>
      </div>
    </div>
  )
}
