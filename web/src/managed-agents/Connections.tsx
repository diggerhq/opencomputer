import { useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Cpu, ExternalLink } from 'lucide-react'
import { useSearchParams } from 'react-router-dom'
import { PageHeader } from '@/components/page-header'
import { SlackMark } from '@/components/slack-mark'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { AuthContext } from '@/hooks/useAuth'
import { addManagedGitHubConnection, linkManagedAgentConnection } from './api'
import { AgentManage, LinkSlack } from './AgentStep'
import { ServiceCard, ServiceRow } from './connections-card'
import { GitHubConnection } from './connections-github'
import { OrgFallbacks } from './OrgFallbacks'
import { computerQueryKey, getComputer } from './computer-api'
import { SlackInstallButton, UnlinkSlackDialog } from './computer-slack'
import { slackLinks } from './computer-state'
import { ToolsAndAccounts } from './connectors/ToolsAndAccounts'

// The organization's connections: the Slack app the computer answers in and
// the GitHub accounts it works in, each person's model subscriptions (and
// the Slack user they belong to, work 083), then the tools and accounts agents
// use and where each works (work 218). A link can also ask to connect an
// account (`?connect=1&service=…`).

function displayResourceName(value: string) {
  return value
    .replace(/[-_]+/g, ' ')
    .replace(/\b\w/g, (character) => character.toUpperCase())
}

export default function ManagedAgentConnections() {
  const computerEnabled =
    useContext(AuthContext)?.user?.computerEnabled ?? false
  const [searchParams] = useSearchParams()
  const connectionStarted = useRef(false)
  const [connectionRequestState, setConnectionRequestState] = useState<
    'idle' | 'connecting' | 'connected' | 'failed'
  >('idle')
  const requestedService = searchParams.get('service')
  const requestedAlias = searchParams.get('alias') || 'default'

  useEffect(() => {
    if (
      searchParams.get('connect') !== '1' ||
      !requestedService ||
      connectionStarted.current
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
  }, [requestedAlias, requestedService, searchParams])

  return (
    <div className="max-w-3xl">
      <PageHeader
        title="Connections"
        description="Where OpenComputer works for your organization."
      />

      <div className="space-y-4">
        {requestedService && (
          <Notice>
            <p className="font-medium">
              Connect {displayResourceName(requestedService)} as “
              {requestedAlias}”
            </p>
            <p className="text-muted-foreground mt-0.5">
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
        <ToolsAndAccounts hasThreads={computerEnabled} />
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
          />
        ) : null
      }
    >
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
                  <Button variant="ghost" size="sm" asChild>
                    <a href={web} target="_blank" rel="noreferrer">
                      Open
                      <ExternalLink className="size-3.5" aria-hidden />
                    </a>
                  </Button>
                ) : null}
                <Button
                  variant="ghost"
                  size="sm"
                  tone="danger"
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
  const section = useRef<HTMLDivElement>(null)
  const [params] = useSearchParams()
  const status = useQuery({
    queryKey: computerQueryKey,
    queryFn: getComputer,
    refetchInterval: 60_000,
  })
  const agent = status.data?.agent
  const ready = Boolean(agent)
  useEffect(() => {
    if (ready && params.get('section') === 'models') {
      section.current?.focus({ preventScroll: true })
      section.current?.scrollIntoView({ block: 'start' })
    }
  }, [ready, params])
  if (!agent) return null
  return (
    <div ref={section} tabIndex={-1} className="scroll-mt-5 outline-none">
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
        <OrgFallbacks />
      </ServiceCard>
    </div>
  )
}
