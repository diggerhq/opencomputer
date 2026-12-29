import { useContext, useRef, useState } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import { AuthContext } from '@/hooks/useAuth'
import { notifyError } from '@/lib/errors'
import { launchAuthorizationWindow } from '@/managed-agents/authorization-window'
import { isSecurePage } from '@/managed-agents/connectors/accounts'
import {
  chooseTools,
  connect,
  getConnection,
  getTools,
  listConnections,
} from '@/managed-agents/connectors/api'
import { ACTS } from './pane-classes'

type Scope = 'session' | 'user'

const CHOICES = [
  { scope: 'session', text: 'Only here', variant: 'secondary' },
  { scope: 'user', text: 'In all my threads', variant: 'outline' },
] as const

/**
 * A connector the agent asked for, which the person has no account at that it could use yet: they sign
 * in from here, in a new tab, and come back to one choice that approves its tools and gives it to the
 * thread. Choosing tools one by one stays on the Connections page.
 */
export function ConnectHere({
  connector,
  name,
  scopes,
  pending: granting,
  onGrant,
  dismiss,
}: {
  connector: string
  name: string
  scopes: Scope[]
  /** The grant itself is under way. */
  pending: boolean
  onGrant: (connectionId: string, scope: Scope) => Promise<unknown>
  dismiss: React.ReactNode
}) {
  const me = useContext(AuthContext)?.user?.id ?? ''
  const [waiting, setWaiting] = useState(false)
  const mine = useQuery({
    queryKey: ['connect-here', connector, me],
    queryFn: async () =>
      (await listConnections(connector)).filter(
        (c) => c.owner === me && c.state !== 'disconnected',
      ),
    enabled: !!me,
    retry: false,
    // Signing in finishes in the other tab.
    refetchOnWindowFocus: 'always',
    refetchInterval: (query) =>
      waiting &&
      !query.state.data?.some((c) => c.state !== 'pending' && c.tools.total > 0)
        ? 3_000
        : false,
  })
  // Signed in, with tools none of which is approved yet.
  const ready = mine.data?.find(
    (c) => c.state !== 'pending' && c.tools.total > 0,
  )
  const signingIn = mine.data?.find((c) => c.state === 'pending')

  const key = useRef<string>(undefined)
  const start = () => {
    setWaiting(true)
    void launchAuthorizationWindow(async () => {
      key.current ??= crypto.randomUUID()
      const connection = signingIn
        ? await getConnection(signingIn.id)
        : await connect(connector, undefined, key.current)
      key.current = undefined
      void mine.refetch()
      const url = connection.next?.url
      if (!url || !isSecurePage(url))
        throw new Error(`${name} gave no secure page to sign in on.`)
      return url
    }).catch((error: unknown) => {
      setWaiting(false)
      notifyError(`Couldn’t connect ${name}.`, error)
    })
  }

  const allow = useMutation({
    mutationFn: async ({ id, scope }: { id: string; scope: Scope }) => {
      const tools = await getTools(id)
      const held = tools.tools.filter((t) => t.state === 'held')
      if (held.length)
        await chooseTools(
          id,
          tools.revision,
          held.map((t) => t.digest),
        )
      await onGrant(id, scope)
    },
  })
  const busy = allow.isPending || granting

  if (ready)
    return (
      <>
        <p className="text-muted-foreground text-meta mt-2 [overflow-wrap:anywhere]">
          Signed in{ready.account ? ` as ${ready.account.name}` : ''}. Allowing
          it approves{' '}
          {ready.tools.total === 1
            ? 'its one tool'
            : `its ${ready.tools.total} tools`}
          .{' '}
          <a
            href="/managed-agents/connections"
            target="_blank"
            rel="noreferrer"
            className="underline underline-offset-2"
          >
            Choose them yourself
          </a>
        </p>
        {allow.isError && (
          <p role="alert" className="text-destructive text-meta mt-2">
            That didn’t work. Try again.
          </p>
        )}
        <div className={ACTS}>
          {CHOICES.filter(({ scope }) => scopes.includes(scope)).map(
            ({ scope, text, variant }) => (
              <Button
                key={scope}
                size="sm"
                phone="act"
                variant={variant}
                disabled={busy}
                onClick={() => allow.mutate({ id: ready.id, scope })}
              >
                {busy && allow.variables?.scope === scope ? <Spinner /> : null}
                {text}
              </Button>
            ),
          )}
          {dismiss}
        </div>
      </>
    )

  return (
    <>
      <p className="text-muted-foreground text-meta mt-2">
        {waiting
          ? `Sign in to ${name} in the tab that opened. This carries on by itself.`
          : `Sign in to ${name} with your own account. It opens in a new tab.`}
      </p>
      <div className={ACTS}>
        <Button
          size="sm"
          phone="act"
          variant={waiting ? 'ghost' : 'default'}
          disabled={mine.isPending}
          onClick={start}
        >
          {waiting ? <Spinner /> : null}
          {waiting ? 'Open it again' : `Connect ${name}`}
        </Button>
        {dismiss}
      </div>
    </>
  )
}
