import type { Failure, MutationArgs, Pending } from '@opencomputer/sdk/computer'

// How a refused write is told to the person (R42): what did not go through,
// and why.

// What a refusal's reason or code means to the person; a reason not here is the server's own words.
const CODES: Record<string, string> = {
  insufficient_credits: 'you are out of credits',
  http_402: 'you are out of credits',
  session_not_found: 'this thread no longer exists',
  computer_unavailable: 'your computer is not reachable right now',
  unavailable: 'the service is not reachable right now',
  workspace_unavailable: 'your computer is not reachable right now',
  forbidden: 'you do not have access to this',
  http_403: 'you do not have access to this',
  unauthenticated: 'you are signed out',
  http_401: 'you are signed out',
  turn_in_progress: 'the agent is still working',
  inbox_full: 'too many messages are waiting; try again when the agent catches up',
  too_large: 'it is too long',
  http_413: 'it is too long',
  rate_limited: 'too many requests; try again in a moment',
  model_unavailable: 'that model is not available',
  unsupported_model: 'that model is not available',
  unsupported_effort: 'that effort is not available for this model',
  unsupported_mode: 'that mode is not available',
  use_conversation: 'this version of the app is too old for this bot',
  not_top: 'a bot stays at the top level',
  bot_ended: 'the bot has ended',
  bot_boundary: 'nothing moves in or out of a published bot',
  bot_closed: 'the bot is still being published',
  bot_suspended: 'the bot is suspended, as its owner has left the organization',
  not_in_audience: 'you can no longer write to this bot',
  bot_access: 'a bot is its owner’s alone',
  published: 'a published bot is closed, not deleted: mark it done',
  // What a published bot asked its owner for (design 031 8).
  stale: 'who can talk to the bot changed after it asked, so this no longer says what you would be agreeing to. It will ask again if it still needs it',
  owner_only: 'only the bot’s owner can answer this',
  owner_cannot_give: 'only an admin of your organization can let a bot for everyone use an account',
  same_account: 'another one ticked is the same account, and a bot uses one of them',
  press_a_choice: 'this one is answered with one of its buttons',
  not_open: 'it is already answered',
  no_approved_tools: 'none of its tools is approved now, so approve some first',
  tool_not_approved: 'one of its tools has changed, so read its tools again and approve them',
  not_connected: 'it is not connected any more',
  unknown_member: 'someone you named is not in your organization any more',
  already_published: 'it is published already',
  invalid_request: 'something in it was not accepted',
  conflict: 'it changed meanwhile',
  not_found: 'it no longer exists',
  internal: 'something went wrong on our side',
  // Attachments (work 126).
  attachment_too_large: 'a file is over the size limit',
  attachment_quota: 'this thread has no room for more files',
  attachment_deleted: 'a file expired before it was sent',
  attachment_not_ready: 'a file had not finished uploading',
  attachment_not_found: 'a file is no longer here',
  attachment_lost: 'the upload of a file was interrupted',
  too_many_highlights: 'this thread has as many highlights as it can hold',
  // Schedules (design 027 8.6).
  too_frequent: 'a schedule runs at most every 15 minutes',
  schedule_limit: 'there are as many schedules as there can be',
  too_deep: 'this thread is too far under others for a run to start a thread',
  schedule_ended: 'the schedule has ended',
  schedule: 'it has ended',
  'when.cron': 'that time could not be read',
  'when.timezone': 'that time zone could not be read',
  too_many_runs: 'its earlier runs are still going',
  ended: 'it has ended',
  session_done: 'the thread is done',
  done: 'the thread is done',
  owner_gone: 'the owner of this thread left the organization',
  endsAt: 'it would end before it runs',
  'when.at': 'that time has passed',
  too_many_attachments: 'a message can carry at most 10 files',
}

export const OUT_OF_CREDITS = new Set(['insufficient_credits', 'http_402'])
export function sayFailure(f: Pick<Failure, 'code' | 'reason' | 'detail'>): string {
  // Our words first. The API's sentence, which is written for who calls it, only where there are none.
  const { message } = (f.detail ?? {}) as { message?: unknown }
  return CODES[f.reason] || CODES[f.code] || (typeof message === 'string' && message) || f.reason || f.code
}

// Why a pull request was not merged, or its merge not reverted (work 118).
const MERGE: Record<string, string> = {
  changed: 'it changed since you looked',
  conflicts: 'it conflicts with its base branch',
  draft: 'it is a draft',
  closed: 'it is closed',
  not_merged: 'it is not merged',
  stale: 'that click was a while ago, so merge again if you still mean it',
  checks_failing: 'a check did not pass',
  checks_running: 'its checks are still running',
  merging: 'someone else is merging it',
  writers_only: 'only people who can write to this thread can merge it',
  not_given: 'this bot was not given write access to that repository',
  // The owner reads this too.
  not_in_audience: 'the person this conversation is with can no longer write to the bot',
  github_not_connected: 'GitHub is not connected',
}
export function sayMergeFailure(f: Pick<Failure, 'code' | 'reason' | 'detail'>): string {
  const { message, check } = (f.detail ?? {}) as { message?: unknown; check?: unknown }
  if (f.reason === 'checks_failing' && typeof check === 'string') return `its check “${check}” did not pass`
  if (f.reason === 'checks_running' && typeof check === 'string') return `its check “${check}” is still running`
  const said = MERGE[f.reason] ?? MERGE[f.code]
  if (said) return said
  // GitHub's own words: a rule of the repository, a failing required check.
  if (f.reason === 'blocked' && typeof message === 'string') return `GitHub said “${message.replace(/\.$/, '')}”`
  return sayFailure(f)
}

const SAID: Partial<Record<string, string>> = {
  'thread.done': 'Could not mark it done',
  'thread.place': 'Could not move it',
  'thread.rename': 'Could not rename it',
  'page.set': 'Could not change the page',
  'track.create': 'Could not make the track',
  'doc.save': 'Could not save the Doc',
  'highlight.set': 'Could not change the highlight',
  'need.answer': 'Your answer was not sent',
  undo: 'Could not undo that',
  say: 'Your message was not sent',
  'route.confirm': 'Your message was not sent',
  'route.correct': 'Could not move it',
  'schedule.change': 'Could not change the schedule',
  'schedule.end': 'Could not stop the schedule',
  'schedule.fire': 'Could not run it now',
  'result.merge': 'Not merged',
  'result.revert': 'Could not revert the merge',
}
// What did not go through, as the start of the toast.
export function whatFailed(e: Pending): string {
  if (e.kind === 'mutation' && e.name === 'thread.bot')
    return (e.args as MutationArgs['thread.bot']).bot ? 'Could not make it a bot' : 'Could not make it a thread again'
  return e.kind === 'mutation'
    ? (SAID[e.name] ?? 'That did not go through')
    : e.kind === 'turn' || e.kind === 'session'
      ? 'Your message was not sent'
      : e.kind === 'settings'
        ? 'Could not change the settings'
        : 'That did not go through'
}
