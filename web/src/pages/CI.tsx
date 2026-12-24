import { useEffect, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  ArrowRight,
  Check,
  CircleAlert,
  ExternalLink,
  Gauge,
  GitPullRequest,
  Layers,
  Loader2,
  type LucideIcon,
} from 'lucide-react'
import { getAutumnBilling } from '@/api/client'
import { ApiError } from '@/api/errors'
import { GithubMark } from '@/components/github-mark'
import { PageHeader } from '@/components/page-header'
import { Panel } from '@/components/panel'
import {
  SettingsAction,
  SettingsRow,
  SettingsRowSkeleton,
  SettingsSection,
} from '@/components/settings'
import { StatusBadge } from '@/components/status-badge'
import { CopyLabel } from '@/components/copy-row'
import { Input } from '@/components/form'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { useAuth } from '@/hooks/useAuth'
import { useBillingActions } from '@/hooks/useBillingActions'
import { useBillingPromo } from '@/hooks/useBillingPromo'
import { useCreditState } from '@/hooks/useCreditState'
import {
  billingActionHref,
  maxUpgradeLabel,
  trackUpsellClicked,
  trackUpsellShown,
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
  SWITCH_WORKFLOWS_PROMPT,
  topupNudge,
} from '@/lib/ci'
import { notifyError } from '@/lib/errors'
import { useCopy } from '@/lib/use-copy'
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
import { addManagedGitHubConnection } from '@/managed-agents/api'
import { launchAuthorizationWindow } from '@/managed-agents/authorization-window'
import { relativeTime } from '@/managed-agents/computer-state'
import { githubInstallationSettingsUrl } from '@/managed-agents/github-connection'
import { getRepositoryInstallations, useOrg } from '@/managed-agents/work/api'

// CI runners on the computer (serverless-agents-ws work 168): the Max gate,
// the two ticks and the overflow cap, the GitHub permission, the slots and
// this month's overflow, recent jobs, and a prompt that switches a
// repository's workflows in the person's own coding agent. It is also CI's
// own signup (`app.opencomputer.dev/?ci=1` lands here, past the setup
// paywall): connect GitHub, subscribe to Max, and Stripe returns here with
// `?usage-plan=max`, which turns CI on once. No coding agent is asked for.

const CAPACITY = `${CI_GUARANTEED_SLOTS} jobs at once guaranteed, up to ${CI_BURST_SLOTS} when they fit. Overflow runs the rest at $${CI_OVERFLOW_USD_PER_MINUTE}/min per 2 vCPU.`

export default function CI() {
  const { billing, usagePlan } = useCreditState()
  const [searchParams, setSearchParams] = useSearchParams()
  const returning = searchParams.get('usage-plan') === 'max'
  // Back from Stripe: read the plan every 1.5s until Max shows.
  useQuery({
    queryKey: ['autumn-billing'],
    queryFn: getAutumnBilling,
    enabled: returning && usagePlan !== 'max',
    refetchInterval: 1_500,
  })
  const turnedOn = () => {
    const next = new URLSearchParams(searchParams)
    next.delete('usage-plan')
    next.delete('promo')
    setSearchParams(next, { replace: true })
  }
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
        <CiMax turnOn={returning} onTurnedOn={turnedOn} />
      ) : returning ? (
        <p role="status" className="inline-flex items-center gap-2 text-sm">
          <Loader2 className="size-4 animate-spin" aria-hidden />
          Payment received. Activating Max, this takes a few seconds.
        </p>
      ) : (
        <CiUpgrade usagePlan={usagePlan} />
      )}
    </div>
  )
}

/** Not on Max: what CI is and the way in, at the price this org pays. */
function CiUpgrade({ usagePlan }: { usagePlan: UsagePlanId | undefined }) {
  const plan = usagePlan
  const { firstMonth } = useBillingPromo()
  const org = useOrg()
  const actions = useBillingActions({ from: 'ci', usagePlan: plan })
  const installations = useQuery({
    queryKey: ciKeys.installations(org),
    queryFn: getRepositoryInstallations,
  })
  // CI needs a GitHub organization; a personal account alone is not enough.
  const orgs = installations.data?.filter((i) => !isPersonal(i))
  const connected = (orgs?.length ?? 0) > 0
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
          <Feature icon={GitPullRequest} title="One prompt to switch">
            Paste it into your coding agent; it opens the pull request.
          </Feature>
        </div>
      </div>
      <ol className="bg-muted/40 divide-y border-t">
        <SignupStep
          n={1}
          done={connected}
          title="Connect GitHub"
          detail={
            connected
              ? (orgs ?? [])[0]?.accountLogin
              : 'Install the OpenComputer app on a GitHub organization.'
          }
          action={
            installations.isLoading ? null : (
              <ConnectGitHubButton variant={connected ? 'outline' : 'default'}>
                {connected ? 'Add another' : 'Connect GitHub'}
              </ConnectGitHubButton>
            )
          }
        />
        <SignupStep
          n={2}
          title="Subscribe to Max"
          detail="CI turns on when you come back. Checkout with Stripe."
          action={
            <Button
              disabled={!connected || actions.pending}
              onClick={() => {
                trackUpsellClicked({
                  surface: 'ci_page',
                  plan: 'max',
                  usagePlan: plan,
                })
                actions.subscribe.mutate('max')
              }}
            >
              {actions.subscribe.isPending ? (
                <Loader2 className="size-4 animate-spin" aria-hidden />
              ) : null}
              {maxUpgradeLabel(firstMonth)}
              {actions.subscribe.isPending ? null : (
                <ArrowRight className="size-4" aria-hidden />
              )}
            </Button>
          }
        />
      </ol>
    </Panel>
  )
}

function SignupStep({
  n,
  done = false,
  title,
  detail,
  action,
}: {
  n: number
  done?: boolean
  title: string
  detail?: React.ReactNode
  action: React.ReactNode
}) {
  return (
    <li className="flex flex-col gap-3 px-6 py-4 sm:flex-row sm:items-center sm:justify-between">
      <div className="flex items-start gap-3">
        <span
          className={cn(
            'mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full border text-xs',
            done && 'border-emerald-600 bg-emerald-600 text-white',
          )}
        >
          {done ? <Check className="size-3" aria-label="Done" /> : n}
        </span>
        <div>
          <div className="font-medium">{title}</div>
          {detail ? <p className="text-muted-foreground">{detail}</p> : null}
        </div>
      </div>
      {action}
    </li>
  )
}

/** The managed GitHub App install in a popup, as setup's; the page re-reads the installations on focus. */
function ConnectGitHubButton({
  variant = 'default',
  children,
}: {
  variant?: 'default' | 'outline'
  children: React.ReactNode
}) {
  const [starting, setStarting] = useState(false)
  return (
    <Button
      variant={variant}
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
      {starting ? (
        <Loader2 className="size-4 animate-spin" aria-hidden />
      ) : (
        <GithubMark className="size-4" />
      )}
      {children}
    </Button>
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

function CiMax({
  turnOn,
  onTurnedOn,
}: {
  turnOn: boolean
  onTurnedOn: () => void
}) {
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
  // installations from the repositories' first page.
  const repos = useQuery({
    queryKey: ciKeys.installations(org),
    queryFn: getRepositoryInstallations,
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
  useTurnOnOnce(turnOn ? ci : undefined, onTurnedOn)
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
      <SwitchSection />
    </div>
  )
}

/**
 * Back from the CI signup's checkout: CI on, with the defaults' overflow and
 * cap (both ticks), once. CI already on, or a refusal (not an admin), just
 * clears the return.
 */
function useTurnOnOnce(ci: CiSettings | undefined, done: () => void) {
  const org = useOrg()
  const queryClient = useQueryClient()
  const sent = useRef(false)
  const save = useMutation({
    mutationFn: putCiSettings,
    onSuccess: (next) => queryClient.setQueryData(ciKeys.settings(org), next),
    onError: (error) => notifyError("Couldn't turn CI on.", error),
    onSettled: done,
  })
  useEffect(() => {
    if (!ci || sent.current) return
    sent.current = true
    if (ci.enabled) done()
    else save.mutate({ ...ci, enabled: true })
  }, [ci, done, save])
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

function SwitchSection() {
  const org = useOrg()
  const repos = useQuery({
    queryKey: ciKeys.installations(org),
    queryFn: getRepositoryInstallations,
  })
  const [copied, copy] = useCopy(SWITCH_WORKFLOWS_PROMPT)
  const orgs = (repos.data ?? []).filter((i) => !isPersonal(i))
  const count = orgs.reduce(
    (n, i) => n + (i.totalCount ?? i.repositories.length),
    0,
  )
  return (
    <SettingsSection
      title="Switch your workflows"
      description="Paste this into your coding agent, in each repository you want on OpenComputer CI. It opens one pull request."
    >
      <SettingsRow
        action={
          orgs.length === 1 ? (
            <SettingsAction asChild>
              <a href={orgs[0].settingsUrl} target="_blank" rel="noreferrer">
                Configure
                <ExternalLink aria-hidden />
              </a>
            </SettingsAction>
          ) : (
            <SettingsAction asChild>
              <Link to="/managed-agents/connections">
                {orgs.length === 0 ? 'Connect GitHub' : 'Configure'}
              </Link>
            </SettingsAction>
          )
        }
      >
        {repos.isLoading ? (
          <Skeleton className="h-4 w-40" />
        ) : (
          <>
            <p>
              {repos.isError
                ? "Couldn't load your repositories."
                : `${count} ${count === 1 ? 'repository' : 'repositories'} connected`}
            </p>
            <p className="text-muted-foreground text-xs">
              Private ones run here; public ones stay on GitHub.
            </p>
          </>
        )}
      </SettingsRow>
      <div className="relative px-5 py-4">
        <pre className="bg-panel-2 text-foreground max-h-64 overflow-auto rounded-md border px-3 py-2 pr-20 font-mono text-[12px] whitespace-pre-wrap [font-variant-ligatures:none]">
          {SWITCH_WORKFLOWS_PROMPT}
        </pre>
        <Button
          variant="outline"
          size="xs"
          className="absolute top-6 right-7"
          onClick={copy}
        >
          <CopyLabel copied={copied} />
        </Button>
      </div>
    </SettingsSection>
  )
}
