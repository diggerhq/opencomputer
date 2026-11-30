import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ExternalLink, Loader2, Plus, RefreshCw } from 'lucide-react'
import { GithubMark } from '@/components/github-mark'
import { StatusBadge } from '@/components/status-badge'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { ApiError } from '@/api/errors'
import { notifyError } from '@/lib/errors'
import { addManagedGitHubConnection, getManagedGitHubConnections } from './api'
import { launchAuthorizationWindow } from './authorization-window'
import { ServiceCard, ServiceRow } from './connections-card'

const NOT_SET_UP = "GitHub isn't set up on this OpenComputer."

/** The edge's refusal when no GitHub App is configured. */
function githubNotSetUp(error: unknown) {
  return error instanceof ApiError && error.type === 'github_app_not_configured'
}

/** GitHub's settings page for one installation, where repositories are chosen. */
function githubInstallationSettingsUrl(installation: {
  githubInstallationId: number
  accountLogin: string
  accountType: string
}) {
  return installation.accountType === 'Organization'
    ? `https://github.com/organizations/${encodeURIComponent(installation.accountLogin)}/settings/installations/${installation.githubInstallationId}`
    : `https://github.com/settings/installations/${installation.githubInstallationId}`
}

export function GitHubConnection() {
  const installations = useQuery({
    queryKey: ['managed-github-connections'],
    queryFn: getManagedGitHubConnections,
  })
  const [starting, setStarting] = useState<'install' | 'existing'>()
  const start = (mode: 'install' | 'existing') => {
    setStarting(mode)
    void launchAuthorizationWindow(() => addManagedGitHubConnection(mode))
      .catch((error: unknown) =>
        githubNotSetUp(error)
          ? notifyError(NOT_SET_UP)
          : notifyError(
              mode === 'install'
                ? "Couldn't start the GitHub installation."
                : "Couldn't start the GitHub sync.",
              error,
            ),
      )
      .finally(() => setStarting(undefined))
  }
  const accounts = installations.data?.connections ?? []
  // No GitHub App behind this deployment (a self-hosted OpenComputer): nothing to add.
  const notSetUp =
    installations.isSuccess && !installations.data.app && !accounts.length

  return (
    <ServiceCard
      icon={<GithubMark className="size-4" />}
      title="GitHub"
      summary={
        installations.isError
          ? 'GitHub installations are temporarily unavailable.'
          : notSetUp
            ? NOT_SET_UP
            : 'Accounts and repositories OpenComputer can work in.'
      }
      actions={
        installations.isError ? (
          <Button
            variant="outline"
            size="sm"
            onClick={() => void installations.refetch()}
          >
            Try again
          </Button>
        ) : notSetUp ? null : (
          <>
            <Button
              variant="ghost"
              size="sm"
              className="text-muted-foreground"
              title="Pick up installations made on GitHub"
              disabled={Boolean(starting)}
              onClick={() => start('existing')}
            >
              {starting === 'existing' ? (
                <Loader2 className="size-3.5 animate-spin" aria-hidden />
              ) : (
                <RefreshCw className="size-3.5" aria-hidden />
              )}
              Sync
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={Boolean(starting)}
              onClick={() => start('install')}
            >
              {starting === 'install' ? (
                <Loader2 className="size-3.5 animate-spin" aria-hidden />
              ) : (
                <Plus className="size-3.5" aria-hidden />
              )}
              Add account
            </Button>
          </>
        )
      }
    >
      {installations.isLoading ? (
        <div className="divide-y">
          <ServiceRow title={<Skeleton className="h-4 w-28" />} />
        </div>
      ) : accounts.length ? (
        <div className="divide-y">
          {accounts.map((installation) => (
            <ServiceRow
              key={installation.id}
              title={installation.accountLogin}
              detail={
                installation.repositorySelection === 'all'
                  ? 'All repositories'
                  : 'Selected repositories'
              }
              trailing={
                <>
                  {installation.state === 'active' ? null : (
                    <StatusBadge
                      status="stopped"
                      label={
                        installation.state === 'suspended'
                          ? 'Suspended'
                          : 'Removed'
                      }
                    />
                  )}
                  <Button
                    variant="ghost"
                    size="sm"
                    className="text-muted-foreground"
                    asChild
                  >
                    <a
                      href={githubInstallationSettingsUrl(installation)}
                      target="_blank"
                      rel="noreferrer"
                    >
                      Configure
                      <ExternalLink className="size-3.5" aria-hidden />
                    </a>
                  </Button>
                </>
              }
            />
          ))}
        </div>
      ) : installations.isSuccess && !notSetUp ? (
        <p className="text-muted-foreground py-3 pr-5 pl-18 text-sm">
          No accounts yet. Add a GitHub organization or user, then choose its
          repositories.
        </p>
      ) : null}
    </ServiceCard>
  )
}
