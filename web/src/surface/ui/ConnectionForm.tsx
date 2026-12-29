import { useState } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import type { Ask } from '@opencomputer/sdk/computer'
import { Button } from '@/components/ui/button'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { useSurface } from '../hooks'
import { ConnectHere } from './ConnectHere'
import { ACTS } from './pane-classes'

// A service the agent asked to use (work 080): the person lets it use an
// account of theirs, in this thread only or in all their threads, and the
// agent is told to continue. With no account yet, they connect one in a new
// tab: at a connector, from the card itself (ConnectHere). A connector (design 032) is the thread's owner's alone to
// give: anyone else is told so.

type Scope = 'session' | 'user'

const CHOICES = [
  { scope: 'session', text: 'Only here', variant: 'secondary' },
  { scope: 'user', text: 'In all my threads', variant: 'outline' },
] as const

export function ConnectionForm({ ask }: { ask: Ask }) {
  const surface = useSurface()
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
  const connector = !!service?.startsWith('cn_')
  const ownersOnly = options.isSuccess && scopes.length === 0
  const [picked, setPicked] = useState<string | null>(null)
  // The first account is picked until the person picks another.
  const chosen = connections.some((c) => c.id === picked)
    ? picked
    : (connections[0]?.id ?? null)
  const grant = useMutation({
    mutationFn: ({
      scope,
      connectionId = chosen!,
    }: {
      scope: Scope
      connectionId?: string
    }) =>
      surface.grantConnection(
        ask.sessionId,
        { id: service!, name },
        { connectionId, scope },
      ),
  })
  const account = connections.find((c) => c.id === chosen)
  const label = <div className="font-medium">Use {name} here?</div>
  if (!open || !service || grant.isSuccess)
    return (
      <>
        {label}
        {open &&
          (grant.isSuccess ? (
            <div className="text-muted-foreground text-meta mt-2">Allowed</div>
          ) : (
            <div className={ACTS}>
              <Dismiss ask={ask} />
            </div>
          ))}
      </>
    )
  // In a new tab: what it adds is picked up on return.
  const connect = surface.host.platform === 'web' && !ownersOnly && (
    <Button
      asChild
      size="sm"
      phone="act"
      variant={account ? 'ghost' : 'default'}
    >
      <a href="/managed-agents/connections" target="_blank" rel="noreferrer">
        {account ? 'Connect another account' : `Connect ${name}`}
      </a>
    </Button>
  )
  // A connector with no account to give yet: signed in to and given from here, on the web.
  if (
    options.isSuccess &&
    connector &&
    !account &&
    !ownersOnly &&
    surface.host.platform === 'web'
  )
    return (
      <>
        {label}
        {reason && (
          <p className="text-muted-foreground text-meta mt-1">{reason}</p>
        )}
        <ConnectHere
          connector={service}
          name={name}
          scopes={scopes}
          pending={grant.isPending}
          onGrant={(connectionId, scope) =>
            grant.mutateAsync({ scope, connectionId })
          }
          dismiss={<Dismiss ask={ask} />}
        />
      </>
    )
  return (
    <>
      {label}
      {reason && (
        <p className="text-muted-foreground text-meta mt-1">{reason}</p>
      )}
      {options.isPending ? (
        <p className="text-muted-foreground text-meta mt-2">Loading…</p>
      ) : options.isError ? (
        <p role="alert" className="text-destructive text-meta mt-2">
          Your accounts can’t be read right now.
        </p>
      ) : ownersOnly ? (
        <p className="text-muted-foreground text-meta mt-2">
          Only this thread’s owner can let it use {name}.
        </p>
      ) : !account ? (
        <p className="text-muted-foreground text-meta mt-2">
          {connector
            ? `You have no connection to ${name} with an approved tool. Set one up, then come back here.`
            : `You haven’t connected ${name} yet. Connect it, then come back here.`}
        </p>
      ) : connections.length === 1 ? (
        <p className="text-muted-foreground text-meta mt-1 [overflow-wrap:anywhere]">
          It would act as {account.displayName ?? account.label}.
        </p>
      ) : (
        <>
          <p className="text-muted-foreground text-meta mt-2">
            It would act as
          </p>
          <RadioGroup
            aria-label="Account"
            className="phone:gap-0 mt-1 gap-1"
            value={chosen ?? ''}
            onValueChange={setPicked}
            disabled={grant.isPending}
          >
            {connections.map((c) => (
              <label
                key={c.id}
                className="phone:min-h-11 flex items-center gap-2 text-sm [overflow-wrap:anywhere]"
              >
                <RadioGroupItem value={c.id} />
                {c.displayName ?? c.label}
              </label>
            ))}
          </RadioGroup>
        </>
      )}
      {grant.isError && (
        <p role="alert" className="text-destructive text-meta mt-2">
          That didn’t work. Try again.
        </p>
      )}
      <div className={ACTS}>
        {account
          ? CHOICES.filter(({ scope }) => scopes.includes(scope)).map(
              ({ scope, text, variant }) => (
                <Button
                  key={scope}
                  size="sm"
                  phone="act"
                  variant={variant}
                  disabled={grant.isPending}
                  onClick={() => grant.mutate({ scope })}
                >
                  {text}
                </Button>
              ),
            )
          : null}
        <Dismiss ask={ask} />
        {options.isSuccess && connect}
      </div>
    </>
  )
}

function Dismiss({ ask }: { ask: Ask }) {
  const surface = useSurface()
  return (
    <Button
      type="button"
      size="sm"
      phone="act"
      variant="ghost"
      onClick={() => surface.dismissAsk(ask.sessionId, ask.id)}
    >
      No
    </Button>
  )
}
