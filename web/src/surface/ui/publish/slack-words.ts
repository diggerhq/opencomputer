import {
  Refused,
  type BotSlack,
  type BotSlackFailure,
} from '@opencomputer/sdk/computer'
import { sayFailure } from '../../store/failure-text'
import { sentence } from './publish-form'

// What is said about a bot's Slack app where the platform's own sentence is not all of it.

/** Where a person makes the token, and finds the apps they made. */
export const SLACK_APPS = 'https://api.slack.com/apps'

/** Said to the owner before the app is made and while it is there: what we cannot keep for them. */
export const YOURS_IN_SLACK =
  'In Slack the app is yours. You, and anyone you add to it at api.slack.com/apps, can read its signing secret and token there, and change what it may do.'

/** `onToken`: another token is what helps, so it is said on the field. */
export interface NotMade {
  onToken: boolean
  message: string
}

const OF_TOKEN: BotSlackFailure['code'][] = [
  'token_expired',
  'token_not_accepted',
  'other_workspace',
]

/** Slack's no to making the app, which is an answer and not an error. */
export const refusedToken = ({ state, failure }: BotSlack): NotMade | null =>
  state === 'failed' && failure
    ? { onToken: OF_TOKEN.includes(failure.code), message: failure.message }
    : null

/** Why the platform did not ask Slack at all. */
export function whyNotMade(e: unknown): NotMade {
  if (!(e instanceof Refused))
    return {
      onToken: false,
      message:
        'We couldn’t reach the service, so we don’t know whether the app was made.',
    }
  const { field, message } = (e.detail ?? {}) as {
    field?: unknown
    message?: unknown
  }
  if (field === 'configurationToken')
    return {
      onToken: true,
      message:
        'That isn’t the access token. It begins with xoxe.xoxp-; the refresh token beside it won’t do.',
    }
  return {
    onToken: false,
    message:
      typeof message === 'string' && message
        ? message
        : sentence(sayFailure(e)),
  }
}

/** The title over a failure's own sentence. */
export function failedTitle(code: BotSlackFailure['code'] | undefined) {
  if (code === 'removed_from_slack' || code === 'workspace_changed')
    return 'No longer in Slack'
  if (code === 'other_workspace') return 'That was another Slack workspace'
  return 'Slack wouldn’t make the app'
}

export type SlackReturn = { reason: string | null }

/** What Slack's Allow page came back with, in the address it came back to. */
export function slackReturn(): SlackReturn | null {
  const q = new URLSearchParams(window.location.search)
  return q.has('slack') ? { reason: q.get('reason') } : null
}

export function dropSlackReturn() {
  const url = new URL(window.location.href)
  url.searchParams.delete('slack')
  url.searchParams.delete('reason')
  window.history.replaceState(
    window.history.state,
    '',
    url.pathname + url.search + url.hash,
  )
}
