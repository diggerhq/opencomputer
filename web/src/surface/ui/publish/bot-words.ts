import type { BotAudience } from '@opencomputer/sdk/computer'
import { listed } from '@/managed-agents/connectors/accounts'
import type { People } from './people'

// What is said of a bot wherever it is shown: who can talk to it.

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
