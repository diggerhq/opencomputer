import { Refused } from '@opencomputer/sdk/computer'
import type { BotAudience, BotGrant } from '@opencomputer/sdk/computer'
import { listed, plural } from '@/managed-agents/connectors/accounts'
import { whyNot } from '../../store/bot-calls'
import { sayFailure } from '../../store/failure-text'
import type { Used } from '../bot-uses'

// What the Publish dialog works out from what the bot has used and what was ticked (design 031 7).

export type Entry = Pick<BotGrant, 'kind' | 'id' | 'label'>
export const keyOf = (e: Pick<Entry, 'kind' | 'id'>) => `${e.kind}:${e.id}`

/** `everyone` is not null once chosen; `named`: the ids ticked, kept while everyone is chosen. */
export type Who = { everyone: boolean; named: ReadonlySet<string> }

export const audienceOf = (who: Who): BotAudience =>
  who.everyone ? 'org' : { people: [...who.named] }

/** Less the ones who left: nobody sees them to untick them. As it is where the members could not be read. */
export const stillHere = (
  who: Who,
  members: readonly { id: string }[] | undefined,
): Who =>
  members
    ? {
        ...who,
        named: new Set(
          members.filter((m) => who.named.has(m.id)).map((m) => m.id),
        ),
      }
    : who

/** What it has used, in the groups the dialog shows; `tokenOnly` was never seen to be read. */
export const groupsOf = (used: readonly Used[]) => ({
  checkedOut: used.filter((u) => u.kind === 'repository' && u.checkedOut),
  accounts: used.filter((u) => u.kind === 'connection'),
  tokenOnly: used.filter((u) => u.kind === 'repository' && !u.checkedOut),
})

/** Ticked from the start: only what it was seen to read. An account acts as a person, so it is theirs to tick. */
export const suggested = (e: Pick<Used, 'kind' | 'checkedOut'>) =>
  e.kind === 'repository' && e.checkedOut

/** What a publish gives: a connection to use, a repository to read, or to write to where `writes` has its key. A secret is given to the published bot. */
export const grantsOf = (
  entries: readonly Entry[],
  writes: ReadonlySet<string>,
) =>
  entries.flatMap((e) => {
    const { kind, id } = e
    return kind === 'secret' ? [] : [{ kind, id, rights: rightsOf(e, writes) }]
  })

const rightsOf = (e: Entry, writes: ReadonlySet<string>): BotGrant['rights'] =>
  e.kind === 'connection' ? 'use' : writes.has(keyOf(e)) ? 'write' : 'read'

/** What a repository it was given is for. */
export const rightsLine = (rights: BotGrant['rights']) =>
  rights === 'write' ? 'Can read, push and merge' : 'Read only'

const NAMED = 2

/** "It can write to acme/api and act through Linear as Dana." Many are counted. */
export function canUseLine(
  entries: readonly Entry[],
  writes: ReadonlySet<string>,
): string {
  const names = (rights: BotGrant['rights'], one: string, many: string) => {
    const of = entries
      .filter((e) => rightsOf(e, writes) === rights)
      .map((e) => e.label)
    return of.length > NAMED ? plural(of.length, one, many) : listed(of)
  }
  const written = names('write', 'repository', 'repositories')
  const read = names('read', 'repository', 'repositories')
  const accounts = names('use', 'account', 'accounts')
  const parts = [
    written && `write to ${written}`,
    read && `read ${read}`,
    accounts && `act through ${accounts}`,
  ].filter(Boolean)
  return parts.length
    ? `It can ${listed(parts)}.`
    : 'It starts with nothing to use.'
}

/** The entry a refused publish was about, where the platform names it. */
export function refusedEntry(e: unknown): string | null {
  if (!(e instanceof Refused)) return null
  const { grant } = (e.detail ?? {}) as { grant?: Partial<Entry> }
  return grant?.kind && grant.id
    ? keyOf({ kind: grant.kind, id: grant.id })
    : null
}

/** The Doc's revision now, where a publish was refused because the text was made from an earlier one. */
export function docMoved(e: unknown): number | null {
  if (!(e instanceof Refused) || e.reason !== 'rev_moved') return null
  const { rev } = (e.detail ?? {}) as { rev?: unknown }
  return typeof rev === 'number' ? rev : null
}

/** A reason as a sentence of its own. */
export const sentence = (s: string) =>
  `${s.charAt(0).toUpperCase()}${s.slice(1).replace(/\.$/, '')}.`

/** Not a no: the platform could not say just now, and the same request may pass in a moment. */
export const passing = (e: unknown): boolean =>
  e instanceof Refused && e.code === 'unavailable'

/** Why a change was not made, and what to do where waiting is all it takes. */
export const whyNotChanged = (e: unknown): string =>
  `${sentence(whyNot(e))}${passing(e) ? ' Try again in a moment.' : ''}`

/** Said on the entry that was refused. */
export const whyNotGiven = (entry: Entry, e: unknown): string =>
  e instanceof Refused && e.code === 'not_found' && entry.kind === 'repository'
    ? `OpenComputer can’t reach ${entry.label} on GitHub any more. Untick it, or ask an admin to add it again.`
    : `${e instanceof Refused ? sentence(sayFailure(e)) : ''} Untick it to publish without it.`.trim()

/** Said beside the button. */
export function whyNotPublished(e: unknown, onEntry: boolean): string {
  if (!(e instanceof Refused))
    return 'We couldn’t reach the service, so we don’t know whether it was published. Press Publish again: it won’t make a second bot.'
  if (docMoved(e) !== null)
    return 'Not published yet: its Doc changed meanwhile. Choose above which one the new bot starts with.'
  if (e.reason === 'already_published')
    return 'It’s published already. Close this to find the published one, and change that.'
  return `Not published yet. ${onEntry ? 'One thing above needs you.' : whyNotChanged(e)}`
}
