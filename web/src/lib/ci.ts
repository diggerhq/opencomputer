import { billingActionHref, upgradeHref } from '@/lib/billing-onramp'

// CI runners on the computer (serverless-agents-ws work 168): the numbers and
// words the /ci page and the workflow-switch prompt share.

/** Overflow price: per minute per 2 vCPU, drawn from prepaid credits. */
export const CI_OVERFLOW_USD_PER_MINUTE = 0.0012
/** Jobs that always fit on the computer, and the most it runs when memory allows. */
export const CI_GUARANTEED_SLOTS = 4
export const CI_BURST_SLOTS = 8
/** How long a job waits for a slot before it fails (when it can't overflow): 10 minutes, the router's WAIT_MS (Mohamed, 2026-12-11). */
export const CI_WAIT_MINUTES = 10

/** The `runs-on` labels, by size. The router (work 168 PR 4) owns them. */
export const CI_LABELS = {
  small: 'opencomputer',
  medium: 'opencomputer-4cpu',
  large: 'opencomputer-8cpu',
} as const

/** The section of /ci that holds the overflow controls, as a link target. */
export const CI_OVERFLOW_ANCHOR = 'overflow'

/** Why OpenComputer failed a job, in words, with the fix. */
export const CI_REASONS: Record<
  string,
  { text: string; action: string; href: string }
> = {
  plan_required: {
    text: 'CI needs the Max plan.',
    action: 'Upgrade to Max',
    href: upgradeHref('max'),
  },
  ci_disabled: {
    text: 'CI is off for this organization.',
    action: 'Turn it on',
    href: '/ci',
  },
  overflow_off: {
    text: `Your computer was busy for ${CI_WAIT_MINUTES} minutes and overflow is off.`,
    action: 'Turn on overflow',
    href: `/ci#${CI_OVERFLOW_ANCHOR}`,
  },
  credits_empty: {
    text: `Your computer was busy for ${CI_WAIT_MINUTES} minutes and there are no credits for overflow.`,
    action: 'Add credits',
    href: billingActionHref('credits'),
  },
  cap_reached: {
    text: `Your computer was busy for ${CI_WAIT_MINUTES} minutes and overflow reached this month's cap.`,
    action: 'Raise the cap',
    href: `/ci#${CI_OVERFLOW_ANCHOR}`,
  },
  permission_missing: {
    text: 'The GitHub App needs the self-hosted runners permission.',
    action: 'Approve on GitHub',
    href: '/ci',
  },
}

export function ciReason(
  reason: string | null,
  message: string | null,
): { text: string; action?: string; href?: string } | null {
  if (!reason) return null
  return (
    CI_REASONS[reason] ?? { text: message ?? 'OpenComputer could not run it.' }
  )
}

/** Auto top-up nudge while overflow is on; null when there is nothing to say. */
export function topupNudge(input: {
  overflow: boolean
  autoTopup: boolean
  creditsRemainingCents: number
}): 'empty' | 'off' | null {
  if (!input.overflow || input.autoTopup) return null
  return input.creditsRemainingCents <= 0 ? 'empty' : 'off'
}

/** The cap as typed: a whole number of dollars from 1 to 10,000, or null. */
export function parseCap(value: string): number | null {
  if (!/^\d+$/.test(value.trim())) return null
  const n = Number(value.trim())
  return n >= 1 && n <= 10_000 ? n : null
}

/** "$0.42", "$3.10", "$50"; cents may be fractional. */
export function formatCiUsd(cents: number): string {
  const whole = Math.abs(cents % 100) < 0.5
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: whole ? 0 : 2,
    maximumFractionDigits: 2,
  }).format(cents / 100)
}

/**
 * The first message of the agent session that switches one repository's
 * workflows: one pull request, Ubuntu x64 hosted jobs only.
 */
export function switchWorkflowsPrompt(repository: {
  owner: string
  name: string
}): string {
  const repo = `${repository.owner}/${repository.name}`
  return `Switch the GitHub Actions workflows in ${repo} to OpenComputer CI, in one pull request.

In .github/workflows/*.yml and *.yaml:
- Change runs-on: ubuntu-latest, and other GitHub-hosted Ubuntu x64 labels (ubuntu-24.04, ubuntu-22.04, ubuntu-20.04), to runs-on: ${CI_LABELS.small}. Do the same where the label sits in a matrix or a list.
- Where a job clearly needs more than 2 vCPU and 8 GB (it used a larger GitHub runner, or it is a heavy build), use ${CI_LABELS.medium} (4 vCPU, 16 GB) or ${CI_LABELS.large} (8 vCPU, 32 GB) instead.
- Leave macOS, Windows, ARM (ubuntu-*-arm), self-hosted and expression-based runs-on values as they are.
- Change nothing else.

Title the pull request "Run CI on OpenComputer". In its description, list the jobs you switched and the ones you left alone, with why. If no job needs to change, open no pull request and say so.`
}
