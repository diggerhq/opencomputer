import {
  type FormEvent,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Cpu, ExternalLink, Loader2, Plus } from 'lucide-react'
import { useSearchParams } from 'react-router-dom'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { PageHeader } from '@/components/page-header'
import { Panel } from '@/components/panel'
import { ServiceLogo } from '@/components/service-logo'
import { SlackMark } from '@/components/slack-mark'
import { StatusBadge } from '@/components/status-badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import { AuthContext } from '@/hooks/useAuth'
import { notifyError, notifySuccess } from '@/lib/errors'
import { cn } from '@/lib/utils'
import {
  addManagedGitHubConnection,
  claimManagedAgentChannelIdentity,
  disconnectManagedAgentConnection,
  displayManagedAgentName,
  getManagedAgentConnections,
  getManagedAgents,
  linkManagedAgentConnection,
  type ManagedAgentConnection,
} from './api'
import {
  navigateAuthorizationWindow,
  openAuthorizationWindow,
} from './authorization-window'
import { AgentManage, LinkSlack } from './AgentStep'
import { ServiceCard, ServiceRow } from './connections-card'
import { GitHubConnection } from './connections-github'
import {
  clearOrgModelKey,
  computerQueryKey,
  getComputer,
  getOrgModelKeys,
  orgModelKeyQueryKey,
  setOrgModelKey,
  type OrgKeyProvider,
} from './computer-api'
import { SlackInstallButton, UnlinkSlackDialog } from './computer-slack'
import {
  alreadyLinkedCopy,
  SLACK_RETURN_PARAMS,
  slackLinks,
  type SlackReturn,
  slackReturnFromSearch,
} from './computer-state'

// The organization's connections: the Slack app the computer answers in and
// the GitHub accounts it works in, each person's model subscriptions (and
// the Slack user they belong to, work 083), then, less prominently, the Google and
// Linear accounts agents call through callService(). Serverless agents also
// send people here to link a channel identity or connect an account
// (`?channel_link=…`, `?connect=1&service=…`).

function displayResourceName(value: string) {
  return value
    .replace(/[-_]+/g, ' ')
    .replace(/\b\w/g, (character) => character.toUpperCase())
}

// A Google grant's scopes say which service it is; the provider does not.
// Sheets is checked before Drive because a Sheets grant carries drive scopes
// too, and Drive first would claim it.
const GOOGLE_SERVICES = [
  { id: 'calendar', name: 'Google Calendar', scope: '/auth/calendar' },
  { id: 'sheets', name: 'Google Sheets', scope: '/auth/spreadsheets' },
  { id: 'drive', name: 'Google Drive', scope: '/auth/drive' },
  { id: 'gmail', name: 'Gmail', scope: '/auth/gmail.' },
] as const

const OTHER_SERVICES = [
  { id: 'gmail', name: 'Gmail' },
  { id: 'calendar', name: 'Google Calendar' },
  { id: 'drive', name: 'Google Drive' },
  { id: 'sheets', name: 'Google Sheets' },
  { id: 'linear', name: 'Linear' },
] as const

function googleServiceFor(scopes: string[]) {
  return GOOGLE_SERVICES.find((service) =>
    scopes.some((scope) => scope.toLowerCase().includes(service.scope)),
  )
}

function connectionService(connection: ManagedAgentConnection) {
  return (
    googleServiceFor(connection.scopes)?.name ??
    displayResourceName(connection.provider)
  )
}

function connectionServiceId(
  connection: ManagedAgentConnection,
): 'gmail' | 'calendar' | 'drive' | 'sheets' | 'github' | 'linear' | undefined {
  if (connection.provider === 'github') return 'github'
  if (connection.provider === 'linear') return 'linear'
  if (connection.provider !== 'google') return undefined
  // Returning undefined here strands the connection: it cannot be removed.
  return googleServiceFor(connection.scopes)?.id
}

export default function ManagedAgentConnections() {
  const computerEnabled =
    useContext(AuthContext)?.user?.computerEnabled ?? false
  const [searchParams, setSearchParams] = useSearchParams()
  const channelLinkStarted = useRef(false)
  const connectionStarted = useRef(false)
  const [channelLinkState, setChannelLinkState] = useState<
    'idle' | 'linking' | 'linked' | 'failed'
  >('idle')
  const [connectionRequestState, setConnectionRequestState] = useState<
    'idle' | 'connecting' | 'connected' | 'failed'
  >('idle')
  const requestedService = searchParams.get('service')
  const requestedAlias = searchParams.get('alias') || 'default'

  useEffect(() => {
    const token = searchParams.get('channel_link')
    if (!token || channelLinkStarted.current) return
    channelLinkStarted.current = true
    setChannelLinkState('linking')
    void claimManagedAgentChannelIdentity(token)
      .then(() => {
        setChannelLinkState('linked')
        const next = new URLSearchParams(searchParams)
        next.delete('channel_link')
        setSearchParams(next, { replace: true })
      })
      .catch(() => setChannelLinkState('failed'))
  }, [searchParams, setSearchParams])

  useEffect(() => {
    if (
      searchParams.get('connect') !== '1' ||
      !requestedService ||
      connectionStarted.current ||
      channelLinkState === 'linking'
    ) {
      return
    }
    connectionStarted.current = true
    setConnectionRequestState('connecting')
    void (
      requestedService === 'github'
        ? addManagedGitHubConnection('existing').then((authorizationUrl) => ({
            authorizationUrl,
          }))
        : linkManagedAgentConnection(requestedService, requestedAlias)
    )
      .then((result) => {
        if (result.authorizationUrl) {
          window.location.assign(result.authorizationUrl)
          return
        }
        setConnectionRequestState('connected')
      })
      .catch(() => setConnectionRequestState('failed'))
  }, [channelLinkState, requestedAlias, requestedService, searchParams])

  return (
    <div className="max-w-3xl">
      <PageHeader
        title="Connections"
        description="Where OpenComputer works for your organization."
      />

      <div className="space-y-4">
        {channelLinkState !== 'idle' && (
          <Notice>
            {channelLinkState === 'linking' && 'Linking your channel identity…'}
            {channelLinkState === 'linked' &&
              'Channel identity linked. This agent can now use your connections when you message it.'}
            {channelLinkState === 'failed' &&
              'This channel link is invalid or expired. Ask the agent for a new link.'}
          </Notice>
        )}

        {requestedService && (
          <Notice>
            <p className="font-medium">
              Connect {displayResourceName(requestedService)} as “
              {requestedAlias}”
            </p>
            <p className="text-muted-foreground mt-0.5 text-xs">
              {connectionRequestState === 'connecting'
                ? 'Opening secure authorization…'
                : connectionRequestState === 'connected'
                  ? 'This connection is ready for your sessions.'
                  : connectionRequestState === 'failed'
                    ? 'The connection could not be started. Reload this link to try again.'
                    : 'Continue to securely authorize this account.'}
            </p>
          </Notice>
        )}

        {computerEnabled ? <SlackConnection /> : null}
        {computerEnabled ? <ModelConnection /> : null}
        <GitHubConnection />
        <OtherConnections />
      </div>
    </div>
  )
}

function Notice({ children }: { children: ReactNode }) {
  return (
    <div className="bg-muted/50 rounded-lg border px-4 py-3 text-sm">
      {children}
    </div>
  )
}

function SlackConnection() {
  const status = useQuery({
    queryKey: computerQueryKey,
    queryFn: getComputer,
  })
  const [confirmUnlink, setConfirmUnlink] = useState(false)
  const slack = status.data?.slack
  const web = slack ? slackLinks(slack).web : null

  // An install started here comes back here with ?slack=connected|error. The
  // outcome is read once from the URL it arrived with; the effect cleans it.
  const queryClient = useQueryClient()
  const [searchParams, setSearchParams] = useSearchParams()
  const [slackProblem, setSlackProblem] = useState<Exclude<
    SlackReturn,
    { kind: 'connected' } | null
  > | null>(() => {
    const slackReturn = slackReturnFromSearch(searchParams)
    return slackReturn?.kind === 'connected' ? null : slackReturn
  })
  const handledSlackReturn = useRef<string | null>(null)
  useEffect(() => {
    const slackReturn = slackReturnFromSearch(searchParams)
    if (!slackReturn) return
    const key = searchParams.toString()
    if (handledSlackReturn.current === key) return
    handledSlackReturn.current = key
    if (slackReturn.kind === 'connected') notifySuccess('Slack is connected.')
    void queryClient.invalidateQueries({ queryKey: computerQueryKey })
    const next = new URLSearchParams(searchParams)
    for (const param of SLACK_RETURN_PARAMS) next.delete(param)
    setSearchParams(next, { replace: true })
  }, [queryClient, searchParams, setSearchParams])
  const slackProblemCopy =
    slackProblem?.kind === 'already_linked'
      ? alreadyLinkedCopy(slackProblem.notified)
      : slackProblem?.kind === 'error'
        ? { headline: 'Slack is not connected', body: slackProblem.message }
        : null

  return (
    <ServiceCard
      icon={<SlackMark className="size-4" />}
      title="Slack"
      summary={
        status.isError
          ? 'Slack status is temporarily unavailable.'
          : slack?.installed || status.isLoading
            ? 'The workspace where your team works with OpenComputer.'
            : 'Add OpenComputer to your workspace to work with it in Slack.'
      }
      actions={
        status.isError ? (
          <Button
            variant="outline"
            size="sm"
            onClick={() => void status.refetch()}
          >
            Try again
          </Button>
        ) : status.isSuccess && !slack?.installed ? (
          <SlackInstallButton
            variant="outline"
            size="sm"
            label="Add to Slack"
            returnTo="connections"
          />
        ) : null
      }
    >
      {slackProblemCopy && !slack?.installed ? (
        <div role="alert" className="flex items-start gap-3 py-2.5 pr-3 pl-18">
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium">{slackProblemCopy.headline}</p>
            <p className="text-muted-foreground mt-0.5 text-xs">
              {slackProblemCopy.body}
            </p>
          </div>
          <Button
            variant="ghost"
            size="sm"
            className="text-muted-foreground"
            onClick={() => setSlackProblem(null)}
          >
            Dismiss
          </Button>
        </div>
      ) : null}
      {status.isLoading ? (
        <ServiceRow title={<Skeleton className="h-4 w-28" />} />
      ) : slack?.installed ? (
        <>
          <ServiceRow
            title={slack.teamName ?? 'Slack workspace'}
            detail="Workspace"
            trailing={
              <>
                {web ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="text-muted-foreground"
                    asChild
                  >
                    <a href={web} target="_blank" rel="noreferrer">
                      Open
                      <ExternalLink className="size-3.5" aria-hidden />
                    </a>
                  </Button>
                ) : null}
                <Button
                  variant="ghost"
                  size="sm"
                  className="text-muted-foreground hover:text-destructive"
                  onClick={() => setConfirmUnlink(true)}
                >
                  Unlink
                </Button>
              </>
            }
          />
          <SlackYou />
          <UnlinkSlackDialog
            teamName={slack.teamName}
            open={confirmUnlink}
            onOpenChange={setConfirmUnlink}
          />
        </>
      ) : null}
    </ServiceCard>
  )
}

/**
 * Who you are in Slack: subscriptions belong to Slack users, so a person not
 * linked to one links here, by sending a code to the app (work 083).
 */
function SlackYou() {
  const status = useQuery({ queryKey: computerQueryKey, queryFn: getComputer })
  const agent = status.data?.agent
  if (!agent) return null
  const user = agent.linkedSlackUser
  if (agent.linked)
    return (
      <ServiceRow
        title={user?.name ? `@${user.name}` : 'Linked'}
        detail="You, in Slack"
      />
    )
  return (
    <div className="text-muted-foreground border-t py-3 pr-5 pl-18 text-sm">
      <LinkSlack />
    </div>
  )
}

/**
 * Your model subscription: what runs your threads, its health, Replace and
 * Disconnect, or how to connect one. Per person, unlike the rest of the page.
 */
function ModelConnection() {
  const status = useQuery({ queryKey: computerQueryKey, queryFn: getComputer })
  const agent = status.data?.agent
  if (!agent) return null
  return (
    <ServiceCard
      icon={<Cpu className="size-4" aria-hidden />}
      title="Models"
      summary="Choose your coding agent."
    >
      <div className="px-5 py-4 sm:pl-18">
        <AgentManage
          agent={agent}
          slackInstalled={status.data?.slack.installed ?? false}
        />
      </div>
      <OrgModelKey provider="anthropic" />
      <OrgModelKey provider="openai" />
    </ServiceCard>
  )
}

const ORG_KEY_COPY = {
  anthropic: {
    title: 'Organization Anthropic API key',
    who: 'Members without their own Claude subscription',
    label: 'Anthropic API key',
    placeholder: 'sk-ant-…',
  },
  openai: {
    title: 'Organization OpenAI API key',
    who: 'Codex threads of members without their own ChatGPT subscription',
    label: 'OpenAI API key',
    placeholder: 'sk-proj-…',
  },
} as const

/**
 * One of the organization's model API keys: members with no subscription of
 * their own run on it, Claude Code threads on the Anthropic key and Codex
 * threads on the OpenAI key. Only an admin can set or clear it (the server
 * says so to anyone else); only its last four characters ever come back.
 */
function OrgModelKey({ provider }: { provider: OrgKeyProvider }) {
  const copy = ORG_KEY_COPY[provider]
  const queryClient = useQueryClient()
  const keys = useQuery({
    queryKey: orgModelKeyQueryKey,
    queryFn: getOrgModelKeys,
  })
  const key = keys.data?.[provider]
  const [value, setValue] = useState('')
  const [clearing, setClearing] = useState(false)
  const refresh = () =>
    queryClient.invalidateQueries({ queryKey: orgModelKeyQueryKey })
  const save = useMutation({
    mutationFn: (raw: string) => setOrgModelKey(provider, raw),
    onSuccess: async () => {
      setValue('')
      await refresh()
      notifySuccess('Organization key saved.', `${copy.who} run on it.`)
    },
    onError: (error) => notifyError("Couldn't save the key.", error),
  })
  const clear = useMutation({
    mutationFn: () => clearOrgModelKey(provider),
    onSuccess: async () => {
      setClearing(false)
      await refresh()
    },
    onError: (error) => notifyError("Couldn't remove the key.", error),
  })
  if (!key) return null

  function submit(event: FormEvent) {
    event.preventDefault()
    if (value.trim()) save.mutate(value.trim())
  }

  return (
    <div className="border-t px-5 py-4 text-sm sm:pl-18">
      <p className="font-medium">{copy.title}</p>
      <p className="text-muted-foreground mt-0.5">
        {key.set
          ? `${copy.who} run on the key ending …${key.last4}.`
          : `${copy.who} run on it. Admins only.`}
      </p>
      <form onSubmit={submit} className="mt-3 flex gap-2">
        <Input
          type="password"
          autoComplete="off"
          aria-label={copy.label}
          placeholder={
            key.set ? `Replace with ${copy.placeholder}` : copy.placeholder
          }
          value={value}
          onChange={(event) => setValue(event.target.value)}
        />
        <Button type="submit" disabled={!value.trim() || save.isPending}>
          {save.isPending ? <Loader2 className="animate-spin" /> : 'Save'}
        </Button>
        {key.set && (
          <Button
            type="button"
            variant="outline"
            onClick={() => setClearing(true)}
          >
            Remove
          </Button>
        )}
      </form>
      <ConfirmDialog
        open={clearing}
        onOpenChange={setClearing}
        title={`Remove the ${copy.title.replace('Organization ', 'organization ')}?`}
        description={
          provider === 'anthropic'
            ? "Members without their own subscription fall back to the platform's models."
            : "Codex threads without a ChatGPT subscription can't run until a member connects one."
        }
        confirmLabel="Remove"
        destructive
        pending={clear.isPending}
        onConfirm={() => clear.mutate()}
      />
    </div>
  )
}

/**
 * Google and Linear accounts agents use; secondary to Slack and GitHub. Every
 * service gets a row whether or not it is connected, with its accounts below.
 */
function OtherConnections() {
  const connections = useQuery({
    queryKey: ['managed-agent-connections'],
    queryFn: getManagedAgentConnections,
    // Authorization finishes in another window; pick it up on return.
    refetchOnWindowFocus: 'always',
  })
  const agents = useQuery({
    queryKey: ['managed-agents'],
    queryFn: getManagedAgents,
  })
  const agentNames = new Map(
    (agents.data ?? []).map((agent) => [
      agent.id,
      displayManagedAgentName(agent),
    ]),
  )
  const [connecting, setConnecting] = useState<string>()
  const [toRemove, setToRemove] = useState<ManagedAgentConnection>()
  const [removing, setRemoving] = useState(false)
  const [removeError, setRemoveError] = useState<string>()
  const accounts = connections.data ?? []
  const listed = new Set<string>(OTHER_SERVICES.map((service) => service.id))
  const unlisted = accounts.filter(
    (connection) => !listed.has(connectionServiceId(connection) ?? ''),
  )

  const connect = (service: (typeof OTHER_SERVICES)[number]) => {
    // The alias is how agents pick an account in callService(); the first
    // account of a service is named after it, later ones are numbered.
    const taken = new Set(accounts.map((connection) => connection.label))
    let alias: string = service.id
    for (let n = 2; taken.has(alias); n++) alias = `${service.id}-${n}`
    setConnecting(service.id)
    let authorizationWindow: Window
    try {
      authorizationWindow = openAuthorizationWindow()
    } catch (error) {
      setConnecting(undefined)
      notifyError(`Couldn't connect ${service.name}.`, error)
      return
    }
    void linkManagedAgentConnection(service.id, alias)
      .then((result) => {
        if (result.authorizationUrl) {
          navigateAuthorizationWindow(
            authorizationWindow,
            result.authorizationUrl,
          )
          return
        }
        authorizationWindow.close()
        void connections.refetch()
      })
      .catch((error: unknown) => {
        authorizationWindow.close()
        notifyError(`Couldn't connect ${service.name}.`, error)
      })
      .finally(() => setConnecting(undefined))
  }

  // An account is named by who it is; its alias is how agents select it.
  const accountRow = (connection: ManagedAgentConnection, nested: boolean) => {
    const service = connectionServiceId(connection)
    return (
      <OtherRow
        key={connection.id}
        nested={nested}
        icon={
          nested ? undefined : (
            <ServiceLogo
              service={service === 'github' ? undefined : service}
              className="size-4"
            />
          )
        }
        title={
          connection.displayName ||
          displayResourceName(connection.label || connection.provider)
        }
        detail={[
          nested ? undefined : connectionService(connection),
          `Alias ${connection.label}`,
          agentNames.get(connection.agentId),
        ]
          .filter(Boolean)
          .join(' · ')}
        trailing={
          <>
            {connection.status === 'connected' ? null : (
              <StatusBadge status={connection.status} />
            )}
            {service ? (
              <Button
                variant="ghost"
                size="sm"
                className="text-muted-foreground hover:text-destructive"
                onClick={() => {
                  setRemoveError(undefined)
                  setToRemove(connection)
                }}
              >
                Remove
              </Button>
            ) : null}
          </>
        }
      />
    )
  }

  return (
    <section aria-label="Other accounts" className="pt-4">
      <div className="mb-2">
        <h2 className="text-muted-foreground text-sm font-medium">
          Other accounts
        </h2>
        <p className="text-muted-foreground text-xs">
          Google and Linear accounts your agents use.
        </p>
      </div>
      <Panel>
        {connections.isError ? (
          <div className="flex items-center justify-between gap-4 px-5 py-3">
            <p className="text-muted-foreground text-sm">
              Accounts are temporarily unavailable.
            </p>
            <Button
              variant="outline"
              size="sm"
              onClick={() => void connections.refetch()}
            >
              Try again
            </Button>
          </div>
        ) : (
          <div className="divide-y">
            {OTHER_SERVICES.map((service) => {
              const serviceAccounts = accounts.filter(
                (connection) => connectionServiceId(connection) === service.id,
              )
              return (
                <div key={service.id} className="pb-1 last:pb-0">
                  <OtherRow
                    icon={
                      <ServiceLogo service={service.id} className="size-4" />
                    }
                    title={service.name}
                    detail={
                      connections.isLoading ? (
                        <Skeleton className="mt-1 h-3 w-20" />
                      ) : serviceAccounts.length ? undefined : (
                        'Not connected'
                      )
                    }
                    trailing={
                      <Button
                        variant="ghost"
                        size="sm"
                        className="text-muted-foreground"
                        disabled={connections.isLoading || Boolean(connecting)}
                        onClick={() => connect(service)}
                      >
                        {connecting === service.id ? (
                          <Loader2
                            className="size-3.5 animate-spin"
                            aria-hidden
                          />
                        ) : (
                          <Plus className="size-3.5" aria-hidden />
                        )}
                        {serviceAccounts.length ? 'Add account' : 'Connect'}
                      </Button>
                    }
                  />
                  {serviceAccounts.map((connection) =>
                    accountRow(connection, true),
                  )}
                </div>
              )
            })}
            {unlisted.map((connection) => accountRow(connection, false))}
          </div>
        )}
      </Panel>

      <ConfirmDialog
        open={Boolean(toRemove)}
        onOpenChange={(open) => {
          if (!open) setToRemove(undefined)
        }}
        title="Remove account?"
        description={
          toRemove
            ? removeError
              ? `The account could not be removed: ${removeError}`
              : `Agents will no longer be able to use ${toRemove.displayName || `the “${toRemove.label}” account`}. You can reconnect it later.`
            : undefined
        }
        confirmLabel="Remove account"
        destructive
        pending={removing}
        onConfirm={() => {
          if (!toRemove) return
          const service = connectionServiceId(toRemove)
          if (!service) return
          setRemoving(true)
          setRemoveError(undefined)
          void disconnectManagedAgentConnection(
            service === 'github' || service === 'linear' ? service : 'google',
            service,
            toRemove.id,
          )
            .then(() => connections.refetch())
            .then(() => setToRemove(undefined))
            .catch((error: unknown) =>
              setRemoveError(
                error instanceof Error
                  ? error.message
                  : 'The account could not be removed.',
              ),
            )
            .finally(() => setRemoving(false))
        }}
      />
    </section>
  )
}

/**
 * A row on the card grid: icon in the 2.25rem column, text at 4.5rem like the
 * Slack and GitHub rows. Nested rows are a service's accounts: no icon, no
 * divider above, tighter.
 */
function OtherRow({
  icon,
  nested,
  title,
  detail,
  trailing,
}: {
  icon?: ReactNode
  nested?: boolean
  title: ReactNode
  detail?: ReactNode
  trailing?: ReactNode
}) {
  return (
    <div
      className={cn(
        'flex items-center pr-3',
        nested ? 'min-h-10 gap-3 py-1.5 pl-18' : 'min-h-12 gap-4 py-2.5 pl-5',
      )}
    >
      {nested ? null : (
        <div className="flex size-9 shrink-0 items-center justify-center">
          {icon}
        </div>
      )}
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium">{title}</p>
        {detail ? (
          <div className="text-muted-foreground truncate text-xs">{detail}</div>
        ) : null}
      </div>
      {trailing ? (
        <div className="flex shrink-0 items-center gap-1">{trailing}</div>
      ) : null}
    </div>
  )
}
