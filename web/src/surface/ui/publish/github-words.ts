import {
  Refused,
  type BotGitHub,
  type BotGitHubFailure,
} from '@opencomputer/sdk/computer'
import { sayFailure } from '../../store/failure-text'
import type { AppReturn } from './app-return'
import { sentence } from './publish-form'

// What is said of the name a bot acts under on GitHub, where the platform's own sentence is not all of it.

/** The one thing to do about it. `open`: put it right on GitHub; `remove`: only then can it start again. */
export type GitHubStep =
  | 'name'
  | 'create'
  | 'install'
  | 'open'
  | 'again'
  | 'remove'

export interface GitHubLine {
  value: string
  /** Under the value: what the step takes, or why there is one. */
  why?: string
  step: GitHubStep
}

const FAILED: Record<
  BotGitHubFailure['code'],
  { value: string; step: GitHubStep }
> = {
  expired: { value: 'Its app was not created', step: 'again' },
  other_account: { value: 'That was another GitHub account', step: 'again' },
  not_as_asked: { value: 'Its app can’t be used', step: 'again' },
  no_webhook_secret: { value: 'Its app can’t be used', step: 'again' },
  removed_on_github: { value: 'No longer installed on GitHub', step: 'remove' },
  key_rejected: { value: 'GitHub no longer takes its key', step: 'remove' },
}

export function githubLine(github: BotGitHub): GitHubLine {
  switch (github.state) {
    case 'none':
      return {
        value: 'As OpenComputer',
        why: 'With a name of its own, its pull requests, reviews and comments show which bot they are from, and another bot can approve them.',
        step: 'name',
      }
    case 'awaiting_creation':
      return {
        value: 'Two clicks left',
        why: `Create its app on GitHub, then install it. Only an owner of ${github.account.login} can.`,
        step: 'create',
      }
    case 'awaiting_install':
      return {
        value: 'One click left',
        why: `${github.app.name} is created, and not installed in ${github.account.login} yet.`,
        step: 'install',
      }
    case 'active':
      return {
        value: github.app.name,
        why: `In ${github.account.login}. Anywhere else, as OpenComputer.`,
        step: 'remove',
      }
    case 'suspended':
      return {
        value: 'Suspended on GitHub',
        why: `It can’t use GitHub in ${github.account.login} until ${github.app.name} is unsuspended there, or removed here.`,
        step: 'open',
      }
    case 'failed':
      return { ...FAILED[github.failure.code], why: github.failure.message }
  }
}

/** One step from done, or not working: its owner is wanted. */
export const githubWaits = (github: BotGitHub | null): boolean =>
  !!github && !['none', 'active'].includes(github.state)

/** Why the way back from GitHub changed nothing, while the same step is still to do. */
export function whyBack(
  back: AppReturn | null,
  github: BotGitHub,
): string | undefined {
  if (back?.from !== 'github' || !back.reason) return undefined
  if (
    github.state !== 'awaiting_creation' &&
    github.state !== 'awaiting_install'
  )
    return undefined
  const where = github.account.login
  switch (back.reason) {
    case 'invalid_state':
      return 'That link was used already, or was over an hour old.'
    case 'not_created':
      return 'GitHub came back without an app.'
    case 'not_installed':
      return `It was not installed. If GitHub sent a request to an owner of ${where}, ask them to install it.`
    case 'other_account':
      return `That was another GitHub account than ${where}.`
    case 'not_allowed':
      return 'Only its owner can do this.'
    default:
      return 'We couldn’t finish it just now.'
  }
}

/** The same where it is not known which bot it was for, or not theirs to know. */
export const whyBackHome = (reason: string): string =>
  reason === 'other_person'
    ? 'The bot’s GitHub App was not set up. Only the bot’s owner can do that, signed in to the bot’s organization.'
    : 'That link to GitHub was used already, or was over an hour old. Start again from the bot’s Settings.'

export interface NotStarted {
  message: string
  /** The organization has to connect GitHub first, or again. */
  connect: boolean
  /** Which of these it is for has to be said. */
  accounts: { id: number; login: string }[] | null
}

export function whyNotStarted(e: unknown): NotStarted {
  if (!(e instanceof Refused))
    return {
      message: 'We couldn’t reach the service, so nothing was started.',
      connect: false,
      accounts: null,
    }
  const { message, accounts } = (e.detail ?? {}) as {
    message?: unknown
    accounts?: NotStarted['accounts']
  }
  return {
    message:
      typeof message === 'string' && message
        ? message
        : sentence(sayFailure(e)),
    connect:
      e.reason === 'github_not_connected' || e.reason === 'github_reconnect',
    accounts: e.reason === 'account_ambiguous' ? (accounts ?? null) : null,
  }
}
