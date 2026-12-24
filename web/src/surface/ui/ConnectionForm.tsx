import { useId, useState } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import type { Ask } from '@opencomputer/sdk/computer'
import { Button } from '@/components/ui/button'
import { useSurface } from '../hooks'
import { ACTS } from './pane-classes'

// A connection the agent asked for (work 080), answered as Slack's Grant
// button is: pick one of your own connections and grant it to this thread or
// to all your threads; the agent is then told to continue. With none to
// grant, connect one in a new tab and come back.

type Scope = 'session' | 'user'

export function ConnectionForm({ ask }: { ask: Ask }) {
  const surface = useSurface()
  const id = useId()
  const service = ask.connection?.service ?? null
  const reason = ask.connection?.reason ?? null
  const open = ask.status === 'open'
  const options = useQuery({
    queryKey: ['connection-options', ask.sessionId, service],
    queryFn: () => surface.connectionOptions(ask.sessionId, service!),
    enabled: open && !!service,
    retry: false,
    refetchOnWindowFocus: true,
  })
  const name = options.data?.name ?? service ?? 'a service'
  const connections = options.data?.connections ?? []
  const scopes = options.data?.scopes ?? ['session']
  const [picked, setPicked] = useState<string | null>(null)
  const [wanted, setScope] = useState<Scope>('session')
  // All my threads only while it is offered.
  const scope: Scope = scopes.includes(wanted) ? wanted : 'session'
  // The first connection is picked until the person picks another.
  const chosen = connections.some((c) => c.id === picked)
    ? picked
    : (connections[0]?.id ?? null)
  const grant = useMutation({
    mutationFn: () =>
      surface.grantConnection(
        ask.sessionId,
        { id: service!, name },
        { connectionId: chosen!, scope },
      ),
  })
  const label = <>This needs a {name} connection.</>
  if (!open || !service || grant.isSuccess)
    return (
      <>
        <div>{label}</div>
        {open &&
          (grant.isSuccess ? (
            <div className="text-muted-foreground text-meta mt-2">Granted</div>
          ) : (
            <div className={ACTS}>
              <Dismiss ask={ask} />
            </div>
          ))}
      </>
    )
  const connect = surface.host.platform === 'web' && (
    <a
      href="/managed-agents/connections"
      target="_blank"
      rel="noreferrer"
      className="text-sm underline underline-offset-2"
    >
      {connections.length ? 'Connect another account' : `Connect ${name}`}
    </a>
  )
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        if (chosen && !grant.isPending) grant.mutate()
      }}
    >
      <div>{label}</div>
      {reason && (
        <p className="text-muted-foreground text-meta mt-1">{reason}</p>
      )}
      {options.isPending ? (
        <p className="text-muted-foreground text-meta mt-2">Loading…</p>
      ) : options.isError ? (
        <p role="alert" className="text-destructive text-meta mt-2">
          Could not load your connections.
        </p>
      ) : connections.length === 0 ? (
        <p className="text-muted-foreground text-meta mt-2">
          You have no {name} connection yet. Connect one, then come back here.
        </p>
      ) : (
        <fieldset className="mt-2 space-y-1">
          <legend className="sr-only">Connection</legend>
          {connections.map((c) => (
            <label key={c.id} className="flex items-center gap-2 text-sm">
              <input
                type="radio"
                name={`${id}-connection`}
                value={c.id}
                checked={chosen === c.id}
                disabled={grant.isPending}
                onChange={() => setPicked(c.id)}
              />
              {c.displayName ?? c.label}
            </label>
          ))}
        </fieldset>
      )}
      {connections.length > 0 && scopes.includes('user') && (
        <fieldset className="mt-2 flex flex-wrap gap-x-4 gap-y-1">
          <legend className="sr-only">Grant to</legend>
          {(
            [
              ['session', 'This thread'],
              ['user', 'All my threads'],
            ] as const
          ).map(([value, text]) => (
            <label key={value} className="flex items-center gap-2 text-sm">
              <input
                type="radio"
                name={`${id}-scope`}
                value={value}
                checked={scope === value}
                disabled={grant.isPending}
                onChange={() => setScope(value)}
              />
              {text}
            </label>
          ))}
        </fieldset>
      )}
      {grant.isError && (
        <p role="alert" className="text-destructive text-meta mt-1">
          Could not grant the connection. Please retry.
        </p>
      )}
      <div className={ACTS}>
        {connections.length > 0 && (
          <Button type="submit" size="sm" disabled={!chosen || grant.isPending}>
            {grant.isPending ? 'Granting…' : 'Grant and continue'}
          </Button>
        )}
        {connect}
        <Dismiss ask={ask} />
      </div>
    </form>
  )
}

function Dismiss({ ask }: { ask: Ask }) {
  const surface = useSurface()
  return (
    <Button
      type="button"
      size="sm"
      variant="outline"
      onClick={() => surface.dismissAsk(ask.sessionId, ask.id)}
    >
      Dismiss
    </Button>
  )
}
