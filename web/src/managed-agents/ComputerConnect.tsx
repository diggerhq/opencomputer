import { useContext, useEffect, useState } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import { Navigate, useSearchParams } from 'react-router-dom'
import { ExternalLink, Loader2 } from 'lucide-react'
import { PageHeader } from '@/components/page-header'
import {
  Panel,
  PanelContent,
  PanelDescription,
  PanelFooter,
  PanelHeader,
  PanelTitle,
} from '@/components/panel'
import { ServiceLogo } from '@/components/service-logo'
import { Button } from '@/components/ui/button'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { AuthContext } from '@/hooks/useAuth'
import { notifyError } from '@/lib/errors'
import { getManagedAgentConnections, linkManagedAgentConnection } from './api'
import {
  navigateAuthorizationWindow,
  openAuthorizationWindow,
} from './authorization-window'
import {
  grantFromConnectionLink,
  openConnectionLink,
  type ConnectionLinkView,
  type GrantScope,
} from './computer-connect-api'

// Where a Slack thread's Grant button sends someone with nothing to grant yet
// (serverless-agents-ws work 080, step 3): connect the service, choose the
// connection, grant it to the session that asked, and go back to the thread.

const LINK_KEY = 'computer-connect-link'

export default function ComputerConnectPage() {
  const auth = useContext(AuthContext)
  if (auth?.user && !auth.user.computerEnabled)
    return <Navigate to="/" replace />
  return <ComputerConnect />
}

/** The link's token: taken out of the address bar, kept for this tab only. */
function useLinkToken(): string | null {
  const [searchParams, setSearchParams] = useSearchParams()
  const [link] = useState(
    () => searchParams.get('link') ?? sessionStorage.getItem(LINK_KEY),
  )
  useEffect(() => {
    if (!searchParams.has('link')) return
    sessionStorage.setItem(LINK_KEY, searchParams.get('link')!)
    const next = new URLSearchParams(searchParams)
    next.delete('link')
    setSearchParams(next, { replace: true })
  }, [searchParams, setSearchParams])
  return link
}

export function ComputerConnect() {
  const link = useLinkToken()
  const view = useQuery({
    queryKey: ['computer-connection-link', link],
    queryFn: () => openConnectionLink(link!),
    enabled: Boolean(link),
    retry: false,
    // Authorization finishes in another window; pick it up on return.
    refetchOnWindowFocus: 'always',
  })
  const [granted, setGranted] = useState<{ scope: GrantScope }>()

  return (
    <div className="max-w-2xl">
      <PageHeader
        title={view.data ? `Grant ${view.data.name}` : 'Grant a connection'}
        description="A session in Slack asked to use one of your connections."
      />
      {!link ? (
        <Message>
          This page opens from the Grant button in a Slack thread. Click it
          again for a new link.
        </Message>
      ) : view.isPending ? (
        <Message>
          <Loader2 className="size-4 animate-spin" /> Opening the link…
        </Message>
      ) : view.isError ? (
        <Message>{view.error.message}</Message>
      ) : granted ? (
        <Granted view={view.data} scope={granted.scope} />
      ) : (
        <GrantForm
          link={link}
          view={view.data}
          onGranted={(scope) => {
            sessionStorage.removeItem(LINK_KEY)
            setGranted({ scope })
          }}
          refetch={() => void view.refetch()}
        />
      )}
    </div>
  )
}

function Message({ children }: { children: React.ReactNode }) {
  return (
    <Panel>
      <PanelContent className="text-muted-foreground flex items-center gap-2 text-sm">
        {children}
      </PanelContent>
    </Panel>
  )
}

function ThreadLink({ view }: { view: ConnectionLinkView }) {
  if (!view.threadUrl) return null
  return (
    <Button variant="outline" size="sm" asChild>
      <a href={view.threadUrl} target="_blank" rel="noreferrer">
        Open the thread <ExternalLink className="size-3.5" />
      </a>
    </Button>
  )
}

function Granted({
  view,
  scope,
}: {
  view: ConnectionLinkView
  scope: GrantScope
}) {
  return (
    <Panel>
      <PanelHeader>
        <div>
          <PanelTitle>{view.name} is granted</PanelTitle>
          <PanelDescription>
            {scope === 'session'
              ? 'To this thread only. '
              : 'To every thread you start. '}
            The session continues in Slack; you can close this page.
          </PanelDescription>
        </div>
      </PanelHeader>
      <PanelFooter>
        <ThreadLink view={view} />
      </PanelFooter>
    </Panel>
  )
}

function GrantForm({
  link,
  view,
  onGranted,
  refetch,
}: {
  link: string
  view: ConnectionLinkView
  onGranted: (scope: GrantScope) => void
  refetch: () => void
}) {
  const [connectionId, setConnectionId] = useState<string>()
  const [scope, setScope] = useState<GrantScope>('session')
  const [connecting, setConnecting] = useState(false)
  const chosen = connectionId ?? view.connections[0]?.id
  const grant = useMutation({
    mutationFn: () => grantFromConnectionLink(link, chosen, scope),
    onSuccess: () => onGranted(scope),
  })

  const connect = async () => {
    setConnecting(true)
    let authorizationWindow: Window
    try {
      authorizationWindow = openAuthorizationWindow()
    } catch (error) {
      setConnecting(false)
      notifyError(`Couldn't connect ${view.name}.`, error)
      return
    }
    try {
      // The alias is how agents pick an account; the first is named after the service.
      const taken = new Set(
        (await getManagedAgentConnections()).map((c) => c.label),
      )
      let alias: string = view.service
      for (let n = 2; taken.has(alias); n++) alias = `${view.service}-${n}`
      const result = await linkManagedAgentConnection(view.service, alias)
      if (result.authorizationUrl) {
        navigateAuthorizationWindow(
          authorizationWindow,
          result.authorizationUrl,
        )
      } else {
        authorizationWindow.close()
        refetch()
      }
    } catch (error) {
      authorizationWindow.close()
      notifyError(`Couldn't connect ${view.name}.`, error)
    } finally {
      setConnecting(false)
    }
  }

  return (
    <Panel>
      <PanelHeader>
        <div className="flex items-start gap-3">
          <ServiceLogo service={view.service} />
          <div>
            <PanelTitle>
              {view.connections.length
                ? `Choose the ${view.name} account to grant`
                : `Connect ${view.name}`}
            </PanelTitle>
            <PanelDescription>
              {view.connections.length
                ? 'The computer calls it as you, for the sessions you choose. Revoke it any time.'
                : `You have no ${view.name} connection yet. Connect one, then grant it here.`}
            </PanelDescription>
          </div>
        </div>
      </PanelHeader>
      {view.connections.length > 0 && (
        <PanelContent className="space-y-5">
          <div>
            <p id="connect-connection" className="mb-2 text-sm font-medium">
              Connection
            </p>
            <RadioGroup
              aria-labelledby="connect-connection"
              value={chosen ?? ''}
              onValueChange={setConnectionId}
            >
              {view.connections.map((c) => (
                <label key={c.id} className="flex items-center gap-2 text-sm">
                  <RadioGroupItem value={c.id} />
                  <span>{c.label}</span>
                  {c.displayName && (
                    <span className="text-muted-foreground">
                      {c.displayName}
                    </span>
                  )}
                </label>
              ))}
            </RadioGroup>
          </div>
          {view.scopes.length > 1 && (
            <div>
              <p id="connect-scope" className="mb-2 text-sm font-medium">
                For
              </p>
              <RadioGroup
                aria-labelledby="connect-scope"
                value={scope}
                onValueChange={(value) => setScope(value as typeof scope)}
              >
                {(
                  [
                    ['session', 'This thread'],
                    ['user', 'All my threads'],
                  ] as const
                ).map(([value, label]) => (
                  <label
                    key={value}
                    className="flex items-center gap-2 text-sm"
                  >
                    <RadioGroupItem value={value} />
                    {label}
                  </label>
                ))}
              </RadioGroup>
            </div>
          )}
          {grant.isError && (
            <p className="text-destructive text-sm">{grant.error.message}</p>
          )}
        </PanelContent>
      )}
      <PanelFooter>
        {view.connections.length ? (
          <Button
            onClick={() => grant.mutate()}
            disabled={!chosen || grant.isPending}
          >
            {grant.isPending && <Loader2 className="size-4 animate-spin" />}
            {scope === 'session'
              ? 'Grant to this thread'
              : 'Grant to all my threads'}
          </Button>
        ) : (
          <Button onClick={() => void connect()} disabled={connecting}>
            {connecting && <Loader2 className="size-4 animate-spin" />}
            Connect {view.name}
          </Button>
        )}
        <ThreadLink view={view} />
      </PanelFooter>
    </Panel>
  )
}
