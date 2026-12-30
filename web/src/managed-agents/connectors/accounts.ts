import { useContext, useState } from 'react'
import {
  keepPreviousData,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'
import { getOrgMembers } from '@/api/client'
import { AuthContext } from '@/hooks/useAuth'
import {
  getTools,
  listConnections,
  listConnectors,
  listGrants,
  type Connection,
  type Connector,
  type Grant,
  type Tool,
} from './api'

/** An account at a connector, with where it works; `grants` is null when that could not be read. */
export type Account = { connection: Connection; grants: Grant[] | null }
export type ConnectorAccounts = {
  connector: Connector
  accounts: Account[]
  /** Accounts of other people, which only an admin's list has. */
  others: number
}

const CONNECTORS = ['connectors']
export const toolsKey = (connection: string) => [
  ...CONNECTORS,
  'tools',
  connection,
]
const SERVICE_GRANTS = ['connectors', 'service-grants']

/** Who reads the page, and what the organization is to them. */
export function useViewer() {
  const user = useContext(AuthContext)?.user ?? null
  const members = useQuery({
    queryKey: ['org-members'],
    queryFn: getOrgMembers,
  })
  const org = user?.orgs?.find((o) => o.isActive)
  const role = members.data?.find(
    (m) => m.id === user?.id || m.email === user?.email,
  )?.role
  return {
    id: user?.id ?? '',
    /** Only once it is known: nobody is offered what they may be refused. */
    admin: role === 'owner' || role === 'admin',
    /** Whether they are one could not be read. */
    roleUnread: members.isError && role === undefined,
    org: org?.name ?? 'your organization',
    alone: org?.isPersonal ?? false,
  }
}
export type Viewer = ReturnType<typeof useViewer>

/** The connectors the organization added, each with the reader's own accounts at it. */
export function useConnectors(me: string) {
  return useQuery({
    queryKey: [...CONNECTORS, 'list', me],
    queryFn: async (): Promise<ConnectorAccounts[]> =>
      Promise.all(
        (await listConnectors()).map(async (connector) => {
          const connections = await listConnections(connector.id)
          return {
            connector,
            others: connections.filter(
              (c) => c.owner !== me && c.state !== 'disconnected',
            ).length,
            accounts: await Promise.all(
              current(connections, me).map(async (connection) => ({
                connection,
                grants: await listGrants(connection.id).catch(() => null),
              })),
            ),
          }
        }),
      ),
    enabled: !!me,
    // Signing in finishes in another window.
    refetchOnWindowFocus: 'always',
  })
}

/** An admin's list has everybody's accounts. One whose sign-in ended stays until another took its place. */
function current(connections: Connection[], me: string) {
  const mine = connections.filter((c) => c.owner === me)
  const live = mine.filter((c) => c.state !== 'disconnected')
  if (live.length) return live
  return mine.filter((c) => c.next?.action === 'connect_again').slice(-1)
}

/** Where accounts at OpenComputer's own services work, by account; null for one that could not be read. */
export const useServiceGrants = (accounts: string[]) =>
  useQuery({
    queryKey: [...SERVICE_GRANTS, ...accounts],
    queryFn: async () =>
      new Map(
        await Promise.all(
          accounts.map(
            async (id) => [id, await listGrants(id).catch(() => null)] as const,
          ),
        ),
      ),
    enabled: accounts.length > 0,
    // While an account more is read, what is known of the others stays.
    placeholderData: keepPreviousData,
  })

export const useTools = (connection: string, enabled = true) =>
  useQuery({
    queryKey: toolsKey(connection),
    queryFn: () => getTools(connection),
    // The platform asks the server again no more often than this.
    staleTime: 60_000,
    enabled,
  })

/** Reads again everything the section shows. */
export function useReread() {
  const client = useQueryClient()
  return () => client.invalidateQueries({ queryKey: CONNECTORS })
}

/** How long until a sign-in is looked at again: often at first, then less, then only on return to the page. */
export function pollAfter(waited: number) {
  if (waited < 60_000) return 2000
  if (waited < 10 * 60_000) return 10_000
  return false
}

export const isChosen = (tool: Tool) => tool.state === 'approved'
/** Chosen once, and its server has described it differently since. */
export const isChanged = (tool: Tool) =>
  tool.state === 'held' && tool.previous !== null
export const pinOf = ({ name, digest }: Tool) => ({ name, digest })

export const has = (grants: Grant[], scope: string) =>
  grants.some((g) => g.scope === scope)
export const count = (grants: Grant[], scope: string) =>
  grants.filter((g) => g.scope === scope).length

export const plural = (n: number, one: string, many = `${one}s`) =>
  `${n} ${n === 1 ? one : many}`

/** The address comes from a server somebody added: only a secure page of the web is opened. */
export function isSecurePage(url: string) {
  try {
    return new URL(url).protocol === 'https:'
  } catch {
    return false
  }
}

/** Where a connector is, as people read it; nothing for a catalogue service, which its name says. */
export const whereOf = (connector: {
  url: string
  catalogue?: string | null
}) => (connector.catalogue ? '' : hostOf(connector.url))

export const hostOf = (url: string) => {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

/** "a", "a and b", "a, b and c". */
export const listed = (items: string[]) =>
  items.length < 2
    ? (items[0] ?? '')
    : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`

/** Every place an account works, in a person's words. */
export const placesOf = (grants: Grant[], org: string) => [
  ...(has(grants, 'user') ? ['all your threads'] : []),
  ...(has(grants, 'everyone') ? [`everyone’s threads at ${org}`] : []),
  ...(has(grants, 'bot') ? [plural(count(grants, 'bot'), 'bot')] : []),
  ...(has(grants, 'session')
    ? [plural(count(grants, 'session'), 'single thread')]
    : []),
]

/** The places a person may tick. */
export type Places = { mine: boolean; everyone: boolean; threads: boolean }

export const placesIn = (grants: Grant[]): Places => ({
  mine: has(grants, 'user'),
  everyone: has(grants, 'everyone'),
  threads: has(grants, 'session'),
})

/**
 * The places as a dialog shows them: what is so now (`base`, read again while it is open), under what the
 * person changed. Only the places they changed are kept, and one put back is no change: what somebody else
 * turned on or off meanwhile must never be sent as this person's choice.
 */
export function usePlaces(base: Places) {
  const [asked, setAsked] = useState<Partial<Places>>({})
  const change = (place: keyof Places, on: boolean) =>
    setAsked({ ...asked, [place]: on === base[place] ? undefined : on })
  const places: Places = {
    mine: asked.mine ?? base.mine,
    everyone: asked.everyone ?? base.everyone,
    threads: asked.threads ?? base.threads,
  }
  return [places, change] as const
}

export const UNREAD = 'Where it works can’t be read right now.'

/** Where it works as last read: a read that fails does not take an open dialog, and what it says, away. */
export function useLastRead(grants: Grant[] | null) {
  const [last, setLast] = useState(grants)
  if (grants && grants !== last) setLast(grants)
  return grants ?? last
}

/** What ticking comes to, said before it is done. */
export function outcome(places: Places, grants: Grant[], org: string) {
  const bots = count(grants, 'bot')
  const also = [
    ...(places.threads
      ? [plural(count(grants, 'session'), 'single thread')]
      : []),
    ...(bots ? [plural(bots, 'published bot')] : []),
  ]
  const first = places.everyone
    ? `Works in everyone’s threads at ${org}${places.mine ? ', yours too' : ''}.`
    : places.mine
      ? 'Works in all your threads.'
      : also.length
        ? `Works in ${also.join(' and ')}.`
        : 'Works nowhere until you tick a place.'
  const rest = places.everyone
    ? also.length
      ? `Also in ${also.join(' and ')}.`
      : ''
    : places.mine
      ? also.length
        ? `Also in ${also.join(' and ')}.`
        : 'Nowhere else.'
      : also.length
        ? 'Nowhere else.'
        : ''
  return { first, rest }
}
