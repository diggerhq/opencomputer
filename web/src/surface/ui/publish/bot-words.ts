import type { BotAudience, BotSlack } from '@opencomputer/sdk/computer'
import { listed } from '@/managed-agents/connectors/accounts'
import type { People } from './people'
import { failedTitle } from './slack-words'

// What is said of a bot wherever it is shown: who can talk to it, and the state of its Slack app.

const NAMED = 3

/** A name for a member: one who left is no longer listed, and none is until the list is read. */
export const memberName = (people: People | null, id: string) =>
  people
    ? (people.members.find((m) => m.id === id)?.name ?? 'Someone who left')
    : 'A teammate'

/** "Everyone at Acme", "No one else yet", "Dana Okafor", "Dana and someone who left", "Dana, Priya and 2 more". Counted while `people` is null. `org`: its name, where that is known sooner. */
export function audienceLine(
  audience: BotAudience | null,
  people: People | null,
  org = people?.org,
): string {
  if (audience === 'org' || !audience)
    return org ? `Everyone at ${org}` : 'Everyone'
  const ids = audience.people
  if (!ids.length) return 'No one else yet'
  if (!people) return `${ids.length} ${ids.length === 1 ? 'person' : 'people'}`
  const here = ids.flatMap(
    (id) => people.members.find((m) => m.id === id)?.name ?? [],
  )
  const left = ids.length - here.length
  if (!here.length)
    return left === 1 ? 'Someone who left' : `${left} people who left`
  if (ids.length === 1) return here[0]
  const first = here.map((name) => name.split(' ')[0])
  const gone = left
    ? [left === 1 ? 'someone who left' : `${left} who left`]
    : []
  return ids.length <= NAMED
    ? listed([...first, ...gone])
    : `${first.slice(0, NAMED - 1).join(', ')} and ${ids.length - Math.min(first.length, NAMED - 1)} more`
}

/** The one thing to do about a bot's Slack app. `check`: see at Slack whether an admin approved; `reread`: whether Slack ever answered. */
export type SlackStep =
  | 'add'
  | 'connect'
  | 'allow'
  | 'check'
  | 'reread'
  | 'open'
  | 'again'
  | 'readd'

export interface SlackLine {
  value: string
  /** Under the value: why the last try came to nothing. */
  why?: string
  step: SlackStep | null
}

/** `org`: whose Slack it is, where the platform has not said. */
export function slackLine(
  slack: BotSlack,
  { org, open }: { org: string | undefined; open: boolean },
): SlackLine {
  const { state, failure, installUrl, team, app } = slack
  const whose = team?.name ?? org
  // A bot goes to the organization's own workspace, so there has to be one.
  const connect = !team && (state === 'none' || state === 'failed')
  switch (state) {
    case 'none':
      return connect
        ? {
            value: `${whose ? `${whose}’s` : 'Your'} Slack isn’t connected`,
            step: 'connect',
          }
        : { value: 'Not added', step: 'add' }
    case 'creating':
      return { value: 'Making its app…', step: null }
    case 'awaiting_consent':
      return { value: 'One click left', why: failure?.message, step: 'allow' }
    case 'awaiting_approval':
      return { value: 'Waiting for your Slack admin', step: 'check' }
    case 'unknown':
      return { value: 'We didn’t hear back from Slack', step: 'reread' }
    case 'active': {
      const at = `@${app?.name ?? 'its app'}${whose ? ` in ${whose}` : ''}`
      return open
        ? { value: at, step: app?.url ? 'open' : null }
        : { value: `${at}, where it no longer answers`, step: null }
    }
    case 'failed':
      return {
        value: failedTitle(failure?.code),
        why: failure?.message,
        step: connect
          ? 'connect'
          : failure?.code === 'removed_from_slack' && installUrl
            ? 'readd'
            : 'again',
      }
  }
}

/** One step from done, or failed: its owner is wanted. */
export const slackWaits = (slack: BotSlack | null): boolean =>
  !!slack && !['none', 'creating', 'active'].includes(slack.state)
