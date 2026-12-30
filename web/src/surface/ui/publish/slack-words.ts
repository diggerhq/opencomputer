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

const NOT_ACCESS = 'That isn’t an access token. Slack’s begins with xoxe.xoxp-.'

/** What is wrong with the token as typed, by its shape; null while it may still become one. */
export function wrongToken(typed: string): string | null {
  const token = typed.trim()
  if (token.startsWith('xoxe-'))
    return 'That’s the refresh token. The access token begins with xoxe.xoxp-.'
  const mayBe = ['xoxe.xoxp-', 'xoxe.xoxb-'].some(
    (begins) => token.startsWith(begins) || begins.startsWith(token),
  )
  return mayBe && /^[\w.-]*$/.test(token) ? null : NOT_ACCESS
}

/** The one thing the dialog is at, by the state the platform gives. */
export type Moment =
  | 'paste'
  | 'making'
  | 'allow'
  | 'approval'
  | 'unknown'
  | 'done'

export function momentOf(slack: BotSlack | null): Moment {
  switch (slack?.state) {
    case 'creating':
      return 'making'
    case 'awaiting_consent':
      return 'allow'
    case 'awaiting_approval':
      return 'approval'
    case 'unknown':
      return 'unknown'
    case 'active':
      return 'done'
    case 'failed':
      // Taken out in Slack, its app is still made: one click puts it back.
      return slack.installUrl ? 'allow' : 'paste'
    default:
      return 'paste'
  }
}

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

/** Whether Continue does something: not with a token that is not one, nor again with the one Slack refused. */
export const mayContinue = (o: {
  token: string
  making: boolean
  notMade: NotMade | null
}): boolean =>
  !o.making && !!o.token.trim() && !wrongToken(o.token) && !o.notMade?.onToken

/** What is wrong, said under the field. With nothing typed yet, that is why the last try made no app. */
export const saidOfToken = (o: {
  token: string
  notMade: NotMade | null
  slack: BotSlack | null
}): NotMade | null => {
  const message = wrongToken(o.token)
  if (message) return { onToken: true, message }
  return o.notMade ?? (o.slack && !o.token ? refusedToken(o.slack) : null)
}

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
      message: NOT_ACCESS,
    }
  return {
    onToken: false,
    message:
      typeof message === 'string' && message
        ? message
        : sentence(sayFailure(e)),
  }
}

/** What is asked before a bot is taken out of Slack, by its owner or an admin. */
export const askTakeOut = (name: string, where: string) => ({
  title: `Remove ${name} from Slack?`,
  description: `It stops answering in ${where} at once. Its Slack chats stay readable here.`,
  confirmLabel: 'Remove',
  destructive: true,
})

/** Why it was not taken out, or that nobody knows. */
export const notTakenOut = (e: unknown): string =>
  e instanceof Refused
    ? whyNotMade(e).message
    : 'We couldn’t reach the service, so we don’t know whether it was removed.'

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
