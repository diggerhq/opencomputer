import { useEffect, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  CircleAlert,
  ExternalLink,
  Gauge,
  GitPullRequest,
  Layers,
  Loader2,
  type LucideIcon,
} from 'lucide-react'
import { ApiError } from '@/api/errors'
import { PageHeader } from '@/components/page-header'
import { Panel } from '@/components/panel'
import {
  SettingsAction,
  SettingsRow,
  SettingsRowSkeleton,
  SettingsSection,
} from '@/components/settings'
import { StatusBadge } from '@/components/status-badge'
import { Input } from '@/components/form'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { useAuth } from '@/hooks/useAuth'
import { useCreditState } from '@/hooks/useCreditState'
import {
  billingActionHref,
  planPriceLabel,
  trackUpsellClicked,
  trackUpsellShown,
  upgradeHref,
  type UsagePlanId,
} from '@/lib/billing-onramp'
import {
  CI_BURST_SLOTS,
  CI_GUARANTEED_SLOTS,
  CI_LABELS,
  CI_OVERFLOW_ANCHOR,
  CI_OVERFLOW_USD_PER_MINUTE,
  CI_WAIT_MINUTES,
  ciReason,
  formatCiUsd,
  parseCap,
  switchWorkflowsPrompt,
  topupNudge,
} from '@/lib/ci'
import { notifyError } from '@/lib/errors'
import { cn } from '@/lib/utils'
import {
  CI_DEFAULTS,
  ciKeys,
  getCiSettings,
  getCiStatus,
  putCiSettings,
  type CiInstallation,
  type CiJob,
  type CiSettings,
  type CiStatus,
} from '@/managed-agents/ci-api'
import { createSession } from '@/managed-agents/computer-api'
import { relativeTime } from '@/managed-agents/computer-state'
import { githubInstallationSettingsUrl } from '@/managed-agents/github-connection'
import {
  getRepositories,
  useOrg,
  workKeys,
  type GrantingInstallation,
} from '@/managed-agents/work/api'

// CI runners on the computer (serverless-agents-ws work 168): the Max gate,
// the two ticks and the overflow cap, the GitHub permission, the slots and
// this month's overflow, recent jobs, and the agent that switches a
// repository's workflows.

const CAPACITY = `${CI_GUARANTEED_SLOTS} jobs at once guaranteed, up to ${CI_BURST_SLOTS} when they fit. Overflow runs the rest at $${CI_OVERFLOW_USD_PER_MINUTE}/min per 2 vCPU.`

export default function CI() {
  const { billing, usagePlan } = useCreditState()
  return (
    <div className="mx-auto w-full max-w-3xl pb-16">
      <PageHeader
        title="CI"
        description="Run your GitHub Actions on your computer, next to your agents."
        className="mb-8"
      />
      {!billing ? (
        <Skeleton role="status" aria-label="Loading" className="h-64" />
      ) : usagePlan === 'max' ? (
        <CiMax />
      ) : (
        <CiUpgrade usagePlan={usagePlan} />
      )}
    </div>
  )
}

/** Not on Max: what CI is and the way in. */
function CiUpgrade({ usagePlan }: { usagePlan: UsagePlanId | undefined }) {
  const plan = usagePlan
  useEffect(() => {
    trackUpsellShown({ surface: 'ci_page', plan: 'max', usagePlan: plan })
  }, [plan])
  return (
    <Panel className="overflow-hidden text-sm">
      <div className="space-y-5 p-6">
        <div className="space-y-1.5">
          <Badge variant="secondary">Included with Max</Badge>
          <h2 className="text-lg font-semibold tracking-tight">
            Your CI, on your computer
          </h2>
          <p className="text-muted-foreground">
            Change one line and each job runs in a fresh, throwaway VM next to
            your agents.
          </p>
        </div>
        <pre className="bg-muted/60 overflow-x-auto rounded-md border font-mono text-[13px] leading-6">
          <code className="block px-4 py-2">
            <span className="block text-red-600 dark:text-red-400">
              - runs-on: ubuntu-latest
            </span>
            <span className="block text-emerald-700 dark:text-emerald-400">
              + runs-on: {CI_LABELS.small}
            </span>
          </code>
        </pre>
        <div className="grid gap-3 sm:grid-cols-3">
          <Feature
            icon={Layers}
            title={`${CI_GUARANTEED_SLOTS}–${CI_BURST_SLOTS} jobs at once`}
          >
            {CI_GUARANTEED_SLOTS} guaranteed, up to {CI_BURST_SLOTS} when they
            fit.
          </Feature>
          <Feature
            icon={Gauge}
            title={`$${CI_OVERFLOW_USD_PER_MINUTE}/min overflow`}
          >
            Per 2 vCPU, from prepaid credits, up to a monthly cap you set.
          </Feature>
          <Feature icon={GitPullRequest} title="Switched for you">
            An agent opens the pull request that moves your workflows.
          </Feature>
        </div>
      </div>
      <div className="bg-muted/40 flex flex-col gap-4 border-t px-6 py-4 sm:flex-row sm:items-center sm:justify-between">
        <p className="text-muted-foreground">
          Connect GitHub, upgrade, then turn on CI here.
        </p>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" asChild>
            <Link to="/managed-agents/connections">Connect GitHub</Link>
          </Button>
          <Button asChild>
            <Link
              to={upgradeHref('max')}
              onClick={() =>
                trackUpsellClicked({
                  surface: 'ci_page',
                  plan: 'max',
                  usagePlan: plan,
                })
              }
            >
              Upgrade to {planPriceLabel('max')}
            </Link>
          </Button>
        </div>
      </div>
    </Panel>
  )
}

function Feature({
  icon: Icon,
  title,
  children,
}: {
  icon: LucideIcon
  title: string
  children: React.ReactNode
}) {
  return (
    <div className="space-y-1 rounded-md border p-3">
      <Icon className="text-muted-foreground size-4" aria-hidden />
      <div className="font-medium">{title}</div>
      <p className="text-muted-foreground text-xs leading-5">{children}</p>
    </div>
  )
}

function CiMax() {
  const org = useOrg()
  const settings = useQuery({
    queryKey: ciKeys.settings(org),
    queryFn: getCiSettings,
  })
  const status = useQuery({
    queryKey: ciKeys.status(org),
    queryFn: getCiStatus,
    // 404 until the router ships (work 168 PR 4): no CI data yet, not an error.
    retry: false,
    refetchInterval: (q) => (q.state.error ? false : 10_000),
  })
  const notWired =
    status.error instanceof ApiError && status.error.status === 404
  const ci = settings.data ?? (settings.isSuccess ? CI_DEFAULTS : undefined)
  // Without the status route the permission is unknown: list the connected
  // installations from the repositories the switch step reads anyway.
  const repos = useQuery({
    queryKey: workKeys.repositories(org),
    queryFn: getRepositories,
  })
  const fallback = repos.data?.map(
    (i): CiInstallation => ({
      id: i.id,
      accountLogin: i.accountLogin,
      accountType: i.accountType,
      runners: 'unknown',
      approveUrl: null,
    }),
  )
  return (
    <div className="space-y-10">
      <FailureBanner
        jobs={status.data?.jobs ?? []}
        now={status.dataUpdatedAt}
      />
      <RunnersSection ci={ci} />
      <GitHubSection
        installations={
          status.data?.github.installations ??
          (status.isError ? fallback : undefined)
        }
      />
      <LiveSection
        status={status.data}
        loading={status.isLoading}
        notWired={notWired}
        capUsd={ci?.overflowCapUsd ?? CI_DEFAULTS.overflowCapUsd}
      />
      <JobsSection
        jobs={status.data?.jobs}
        loading={status.isLoading}
        notWired={notWired}
      />
      <SwitchSection
        enabled={ci?.enabled ?? false}
        installations={status.data?.github.installations}
      />
    </div>
  )
}

const DAY_MS = 86_400_000

/** The newest job OpenComputer failed in the day before the status was read, with why and the fix. */
function FailureBanner({ jobs, now }: { jobs: CiJob[]; now: number }) {
  const failed = jobs.find(
    (j) => j.reason !== null && now - new Date(j.at).getTime() < DAY_MS,
  )
  if (!failed) return null
  const reason = ciReason(failed.reason, failed.message)
  if (!reason) return null
  return (
    <Alert variant="destructive">
      <CircleAlert aria-hidden />
      <AlertTitle>
        A job failed without running: {failed.repository} · {failed.job}
      </AlertTitle>
      <AlertDescription>
        <p>
          {reason.text}{' '}
          {reason.action && reason.href ? (
            <ReasonLink href={reason.href}>{reason.action}</ReasonLink>
          ) : null}
        </p>
      </AlertDescription>
    </Alert>
  )
}

function ReasonLink({
  href,
  children,
}: {
  href: string
  children: React.ReactNode
}) {
  // In-page anchors scroll; other paths route.
  if (href.startsWith('/ci#'))
    return <a href={href.slice('/ci'.length)}>{children}</a>
  return <Link to={href}>{children}</Link>
}

function RunnersSection({ ci }: { ci: CiSettings | undefined }) {
  const org = useOrg()
  const { user } = useAuth()
  const canManage = user?.capabilities?.manageMembers !== false
  const queryClient = useQueryClient()
  const { billing, creditsRemainingCents } = useCreditState()
  const [capDraft, setCapDraft] = useState<string | null>(null)
  const save = useMutation({
    mutationFn: putCiSettings,
    onSuccess: (next) => {
      queryClient.setQueryData(ciKeys.settings(org), next)
      setCapDraft(null)
    },
    onError: (error) => notifyError("Couldn't save the CI settings.", error),
  })
  const disabled = !ci || !canManage || save.isPending
  const change = (patch: Partial<CiSettings>) => {
    if (ci) save.mutate({ ...ci, ...patch })
  }
  const capText = capDraft ?? String(ci?.overflowCapUsd ?? '')
  const cap = parseCap(capText)
  const capChanged = capDraft !== null && cap !== ci?.overflowCapUsd
  const nudge = ci
    ? topupNudge({
        overflow: ci.overflow,
        autoTopup: billing?.autoTopup?.enabled ?? false,
        creditsRemainingCents: creditsRemainingCents ?? 0,
      })
    : null

  return (
    <SettingsSection title="Runners" description={CAPACITY}>
      {!ci ? (
        <div role="status" aria-label="Loading" className="divide-y">
          <SettingsRowSkeleton label={false} />
          <SettingsRowSkeleton label={false} />
          <SettingsRowSkeleton />
        </div>
      ) : (
        <>
          <SettingsRow
            action={
              <Switch
                id="ci-enabled"
                aria-label="Use my computer for CI"
                checked={ci.enabled}
                disabled={disabled}
                onCheckedChange={(enabled) => change({ enabled })}
              />
            }
          >
            <label htmlFor="ci-enabled" className="font-medium">
              Use my computer for CI
            </label>
            <p className="text-muted-foreground">
              Jobs with{' '}
              <code className="font-mono">runs-on: {CI_LABELS.small}</code> run
              in fresh VMs on your computer.
            </p>
          </SettingsRow>
          <div id={CI_OVERFLOW_ANCHOR} className="scroll-mt-6">
            <SettingsRow
              action={
                <Switch
                  id="ci-overflow"
                  aria-label="Overflow when the computer is busy"
                  checked={ci.overflow}
                  disabled={disabled}
                  onCheckedChange={(overflow) => change({ overflow })}
                />
              }
            >
              <label htmlFor="ci-overflow" className="font-medium">
                Overflow when the computer is busy
              </label>
              <p className="text-muted-foreground">
                Extra jobs start right away elsewhere, from your credits. With
                it off, a job waits up to {CI_WAIT_MINUTES} minutes for a slot,
                then fails.
              </p>
            </SettingsRow>
          </div>
          <SettingsRow
            label="Monthly cap"
            htmlFor="ci-cap"
            action={
              capChanged ? (
                <Button
                  size="sm"
                  disabled={cap === null || disabled}
                  onClick={() =>
                    cap !== null && change({ overflowCapUsd: cap })
                  }
                >
                  Save
                </Button>
              ) : null
            }
          >
            <div className="flex items-center gap-2">
              <span className="text-muted-foreground">$</span>
              <Input
                id="ci-cap"
                inputMode="numeric"
                className="h-8 w-28"
                value={capText}
                disabled={disabled || !ci.overflow}
                aria-invalid={cap === null}
                onChange={(e) => setCapDraft(e.target.value)}
              />
              <span className="text-muted-foreground">
                of overflow a month, then jobs fail
              </span>
            </div>
          </SettingsRow>
          {nudge ? (
            <SettingsRow
              action={
                <SettingsAction asChild>
                  <Link to={billingActionHref('credits')}>Billing</Link>
                </SettingsAction>
              }
            >
              <p className={cn(nudge === 'empty' && 'text-destructive')}>
                {nudge === 'empty'
                  ? 'You have no credits, so overflow jobs will fail. Add credits or turn on auto top-up.'
                  : "Turn on auto top-up so overflow doesn't stop when your credits run out."}
              </p>
            </SettingsRow>
          ) : null}
          {!canManage ? (
            <SettingsRow>
              <p className="text-muted-foreground">
                Only an organization admin can change these.
              </p>
            </SettingsRow>
          ) : null}
        </>
      )}
    </SettingsSection>
  )
}

const isPersonal = (i: { accountType: string }) =>
  i.accountType.toLowerCase() !== 'organization'

function approveUrl(i: CiInstallation) {
  return (
    i.approveUrl ??
    githubInstallationSettingsUrl({
      accountLogin: i.accountLogin,
      accountType: i.accountType,
      githubInstallationId: Number(i.id),
    })
  )
}

function GitHubSection({
  installations,
}: {
  installations: CiInstallation[] | undefined
}) {
  return (
    <SettingsSection
      title="GitHub"
      description="CI works with GitHub organizations. An organization admin approves the runner permission once."
    >
      {!installations ? (
        <SettingsRowSkeleton />
      ) : installations.length === 0 ? (
        <SettingsRow
          action={
            <SettingsAction asChild>
              <Link to="/managed-agents/connections">Connect GitHub</Link>
            </SettingsAction>
          }
        >
          <p className="text-muted-foreground">No GitHub account connected.</p>
        </SettingsRow>
      ) : (
        installations.map((i) => (
          <SettingsRow
            key={i.id}
            label={i.accountLogin}
            action={
              !isPersonal(i) && i.runners === 'missing' ? (
                <Button size="sm" asChild>
                  <a href={approveUrl(i)} target="_blank" rel="noreferrer">
                    Approve on GitHub
                    <ExternalLink aria-hidden />
                  </a>
                </Button>
              ) : null
            }
          >
            {isPersonal(i) ? (
              <span className="text-muted-foreground">
                A personal account. CI needs a GitHub organization.
              </span>
            ) : i.runners === 'granted' ? (
              <StatusBadge status="ready" label="Runners allowed" />
            ) : i.runners === 'missing' ? (
              <span>Needs the self-hosted runners permission.</span>
            ) : (
              <StatusBadge status="connected" />
            )}
          </SettingsRow>
        ))
      )}
    </SettingsSection>
  )
}

function LiveSection({
  status,
  loading,
  notWired,
  capUsd,
}: {
  status: CiStatus | undefined
  loading: boolean
  notWired: boolean
  capUsd: number
}) {
  return (
    <SettingsSection title="Now and this month">
      {loading ? (
        <>
          <SettingsRowSkeleton />
          <SettingsRowSkeleton />
        </>
      ) : !status ? (
        <SettingsRow>
          <p className="text-muted-foreground">
            {notWired
              ? 'Live status shows here once CI runs its first job.'
              : "Couldn't load the live status."}
          </p>
        </SettingsRow>
      ) : (
        <>
          <SettingsRow label="Slots">
            <SlotMeter slots={status.slots} />
            <p className="text-muted-foreground mt-1.5">
              {status.slots.busy} busy · {status.slots.guaranteed} guaranteed ·
              up to {status.slots.burst} · {status.queued} queued
            </p>
          </SettingsRow>
          <SettingsRow label="Overflow">
            <OverflowUsage usage={status.usage} capUsd={capUsd} />
          </SettingsRow>
        </>
      )}
    </SettingsSection>
  )
}

function SlotMeter({ slots }: { slots: CiStatus['slots'] }) {
  const cells = Array.from({ length: Math.max(slots.burst, slots.guaranteed) })
  return (
    <div
      role="img"
      aria-label={`${slots.busy} of ${slots.burst} slots busy, ${slots.guaranteed} guaranteed`}
      className="flex gap-1"
    >
      {cells.map((_, i) => (
        <span
          key={i}
          className={cn(
            'h-4 w-6 rounded-sm border',
            i >= slots.guaranteed && 'border-dashed',
            i < slots.busy ? 'bg-primary border-primary' : 'bg-muted',
          )}
        />
      ))}
    </div>
  )
}

function OverflowUsage({
  usage,
  capUsd,
}: {
  usage: CiStatus['usage']
  capUsd: number
}) {
  const capCents = capUsd * 100
  const share = capCents > 0 ? Math.min(1, usage.overflowCents / capCents) : 0
  return (
    <div>
      <p>
        {new Intl.NumberFormat('en-US').format(usage.overflowMinutes)} min ·{' '}
        {formatCiUsd(usage.overflowCents)} of {formatCiUsd(capCents)} cap
      </p>
      <div
        role="meter"
        aria-label="Overflow spent this month"
        aria-valuemin={0}
        aria-valuemax={capCents}
        aria-valuenow={Math.min(usage.overflowCents, capCents)}
        className="bg-muted mt-1.5 h-1.5 w-full max-w-64 overflow-hidden rounded-full"
      >
        <div
          className={cn(
            'h-full rounded-full',
            share >= 0.9 ? 'bg-destructive' : 'bg-primary',
          )}
          style={{ width: `${share * 100}%` }}
        />
      </div>
    </div>
  )
}

// GitHub's words, onto the badge's keys and labels.
const JOB_STATUS: Record<string, { status: string; label?: string }> = {
  succeeded: { status: 'success', label: 'Succeeded' },
  cancelled: { status: 'canceled' },
}

const RAN_ON: Record<string, string> = {
  computer: 'Computer',
  overflow: 'Overflow',
}

function JobsSection({
  jobs,
  loading,
  notWired,
}: {
  jobs: CiJob[] | undefined
  loading: boolean
  notWired: boolean
}) {
  return (
    <SettingsSection title="Recent jobs">
      {loading ? (
        <SettingsRowSkeleton label={false} />
      ) : !jobs || jobs.length === 0 ? (
        <SettingsRow>
          <p className="text-muted-foreground">
            {notWired || jobs
              ? `No jobs yet. They show here once a workflow uses runs-on: ${CI_LABELS.small}.`
              : "Couldn't load recent jobs."}
          </p>
        </SettingsRow>
      ) : (
        jobs.map((job) => <JobRow key={job.id} job={job} />)
      )}
    </SettingsSection>
  )
}

function JobRow({ job }: { job: CiJob }) {
  const reason = ciReason(job.reason, job.message)
  return (
    <SettingsRow
      action={
        <>
          <span className="text-muted-foreground hidden text-xs sm:inline">
            {relativeTime(job.at)}
          </span>
          <StatusBadge
            {...(JOB_STATUS[job.status] ?? { status: job.status })}
          />
        </>
      }
    >
      <p className="truncate">
        {job.url ? (
          <a
            href={job.url}
            target="_blank"
            rel="noreferrer"
            className="hover:underline"
          >
            {job.repository} · {job.workflow} / {job.job}
          </a>
        ) : (
          <>
            {job.repository} · {job.workflow} / {job.job}
          </>
        )}
      </p>
      <p className="text-muted-foreground text-xs">
        {[
          job.label,
          job.ranOn ? (RAN_ON[job.ranOn] ?? job.ranOn) : null,
          job.minutes !== null ? `${job.minutes} min` : null,
        ]
          .filter(Boolean)
          .join(' · ')}
      </p>
      {reason ? (
        <p className="text-destructive text-xs">
          {reason.text}{' '}
          {reason.action && reason.href ? (
            <ReasonLink href={reason.href}>{reason.action}</ReasonLink>
          ) : null}
        </p>
      ) : null}
    </SettingsRow>
  )
}

const REPOS_SHOWN = 6

function SwitchSection({
  enabled,
  installations,
}: {
  enabled: boolean
  installations: CiInstallation[] | undefined
}) {
  const org = useOrg()
  const repos = useQuery({
    queryKey: workKeys.repositories(org),
    queryFn: getRepositories,
  })
  const [all, setAll] = useState(false)
  const permission = new Map(installations?.map((i) => [i.id, i.runners]))
  const rows = (repos.data ?? [])
    .filter((i) => !isPersonal(i))
    .flatMap((i) => i.repositories.map((r) => ({ installation: i, repo: r })))
  const shown = all ? rows : rows.slice(0, REPOS_SHOWN)
  return (
    <SettingsSection
      title="Switch your workflows"
      description={`An agent opens a pull request that changes ubuntu-latest jobs to ${CI_LABELS.small}. macOS, Windows and self-hosted jobs stay as they are.`}
      action={
        rows.length > REPOS_SHOWN ? (
          <SettingsAction onClick={() => setAll((v) => !v)}>
            {all ? 'Show fewer' : `Show all ${rows.length}`}
          </SettingsAction>
        ) : null
      }
    >
      {repos.isLoading ? (
        <SettingsRowSkeleton label={false} />
      ) : rows.length === 0 ? (
        <SettingsRow
          action={
            <SettingsAction asChild>
              <Link to="/managed-agents/connections">Connect GitHub</Link>
            </SettingsAction>
          }
        >
          <p className="text-muted-foreground">
            {repos.isError
              ? "Couldn't load your repositories."
              : 'No repositories from a GitHub organization yet.'}
          </p>
        </SettingsRow>
      ) : (
        shown.map(({ installation, repo }) => (
          <SwitchRow
            key={`${installation.id}:${repo.id}`}
            installation={installation}
            repo={repo}
            blocked={
              !enabled
                ? 'Turn on CI first.'
                : permission.get(installation.id) === 'missing'
                  ? 'Approve the runner permission first.'
                  : !repo.private
                    ? 'Public repositories run on GitHub.'
                    : null
            }
          />
        ))
      )}
    </SettingsSection>
  )
}

function SwitchRow({
  installation,
  repo,
  blocked,
}: {
  installation: GrantingInstallation
  repo: GrantingInstallation['repositories'][number]
  blocked: string | null
}) {
  const navigate = useNavigate()
  const [booting, setBooting] = useState(false)
  const start = useMutation({
    mutationFn: () =>
      createSession(switchWorkflowsPrompt(repo), () => setBooting(true)),
    onSettled: () => setBooting(false),
    onSuccess: (session) =>
      void navigate(`/computer/work/t/${encodeURIComponent(session.id)}`),
    onError: (error) => notifyError("Couldn't start the agent.", error),
  })
  return (
    <SettingsRow
      action={
        <Button
          size="sm"
          variant="outline"
          disabled={blocked !== null || start.isPending}
          onClick={() => start.mutate()}
        >
          {start.isPending ? (
            <Loader2 className="animate-spin" aria-hidden />
          ) : null}
          Switch to OpenComputer CI
        </Button>
      }
    >
      <p className="truncate">
        {installation.accountLogin}/{repo.name}
      </p>
      {booting ? (
        <p role="status" className="text-muted-foreground text-xs">
          Starting your computer…
        </p>
      ) : blocked ? (
        <p className="text-muted-foreground text-xs">{blocked}</p>
      ) : null}
    </SettingsRow>
  )
}
