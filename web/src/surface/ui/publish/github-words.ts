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
  no_webhook_secret: { value: 'Its app can’t be used', step: 'again' },
  removed_on_github: { value: 'No longer installed on GitHub', step: 'remove' },
  key_rejected: { value: 'GitHub no longer takes its key', step: 'remove' },
}

export function githubLine(github: BotGitHub): GitHubLine {
  const { state, account, app, actor, failure } = github
  const where = account?.login ?? 'your account'
  switch (state) {
    case 'none':
      return {
        value: 'As OpenComputer',
        why: 'Under names of their own, two bots can approve each other’s pull requests.',
        step: 'name',
      }
    case 'awaiting_creation':
      return {
        value: 'Two clicks left',
        why: `Create its app, then install it. That takes an owner of ${where} on GitHub, and the app is yours.`,
        step: 'create',
      }
    case 'awaiting_install':
      return {
        value: 'One click left',
        why: `${app?.name ?? 'Its app'} is created, and not installed in ${where} yet.`,
        step: 'install',
      }
    case 'active':
      return {
        value: actor ?? app?.name ?? 'Its own app',
        why: `In ${where}. Anywhere else, as OpenComputer.`,
        step: 'remove',
      }
    case 'suspended':
      return {
        value: 'Suspended on GitHub',
        why: `It can’t use GitHub in ${where} until ${app?.name ?? 'its app'} is unsuspended there, or removed here.`,
        step: app ? 'open' : 'remove',
      }
    case 'failed':
      return failure
        ? { ...FAILED[failure.code], why: failure.message }
        : { value: 'Its app can’t be used', step: 'remove' }
  }
}

/** One step from done, or not working: its owner is wanted. */
export const githubWaits = (github: BotGitHub | null): boolean =>
  !!github && !['none', 'active'].includes(github.state)

/** Why the way back from GitHub changed nothing, while the same step is still to do. */
export function whyBack(
  back: AppReturn | null,
  { state, account }: BotGitHub,
): string | undefined {
  if (back?.from !== 'github' || !back.reason) return undefined
  if (state !== 'awaiting_creation' && state !== 'awaiting_install')
    return undefined
  const where = account?.login ?? 'the account it is for'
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
