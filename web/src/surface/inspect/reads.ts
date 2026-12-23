import type { z } from 'zod'
import { validate } from '@/api/client'
import {
  InspectComputerSchema,
  InspectEventsPageSchema,
  InspectSessionReplySchema,
  InspectSessionsPageSchema,
  InspectUsageSchema,
  type InspectComputer,
  type InspectEventsPage,
  type InspectSession,
  type InspectUsage,
} from '@/api/schemas'
import type { Host } from '../host'

// Inspect's reads (work 026, 6.4 and 7.3), over the host's fetch, each parsed
// where it enters. The live tail is the SDK client's; these are the rest.

export class ReadError extends Error {
  constructor(
    readonly status: number,
    path: string,
  ) {
    super(`${path}: ${status}`)
  }
}

async function read<T>(
  host: Host,
  path: string,
  schema: z.ZodType<T>,
  signal?: AbortSignal,
): Promise<T> {
  const reply = await host.api.fetch(path, { signal })
  if (!reply.ok) throw new ReadError(reply.status, path)
  return validate(schema, await reply.json(), path)
}

// At most this many sessions in the list: ten pages.
const LIST_PAGES = 10

const listPage = (
  host: Host,
  o: { parent?: string; cursor?: string | null; signal?: AbortSignal },
) => {
  const q = new URLSearchParams({
    archived: 'all',
    owner: 'anyone',
    order: 'active',
    limit: '100',
  })
  if (o.parent) q.set('parent', o.parent)
  if (o.cursor) q.set('cursor', o.cursor)
  return read(
    host,
    `/sessions?${q.toString()}`,
    InspectSessionsPageSchema,
    o.signal,
  )
}

/** Every thread the person can read, archived ones too, the latest first. */
export async function listSessions(
  host: Host,
  o: { signal?: AbortSignal } = {},
): Promise<{ sessions: InspectSession[]; more: boolean }> {
  const sessions: InspectSession[] = []
  let cursor: string | null = null
  for (let page = 0; page < LIST_PAGES; page++) {
    const r = await listPage(host, { cursor, signal: o.signal })
    sessions.push(...r.sessions)
    cursor = r.nextCursor
    if (!cursor) return { sessions, more: false }
  }
  return { sessions, more: true }
}

/**
 * The threads under `parent`, or null where the server does not record
 * parents yet: it ignores the filter it does not know and answers with every
 * thread, whose rows then carry no `parentSession`.
 */
export async function childrenOf(
  host: Host,
  parent: string,
  signal?: AbortSignal,
): Promise<InspectSession[] | null> {
  const { sessions } = await listPage(host, { parent, signal })
  if (sessions.some((s) => s.parentSession === undefined)) return null
  return sessions.filter((s) => s.parentSession === parent)
}

export const sessionOf = (host: Host, sid: string, signal?: AbortSignal) =>
  read(
    host,
    `/sessions/${encodeURIComponent(sid)}`,
    InspectSessionReplySchema,
    signal,
  ).then((r) => r.session)

export const usageOf = (host: Host, sid: string, signal?: AbortSignal) =>
  read<InspectUsage>(
    host,
    `/sessions/${encodeURIComponent(sid)}/usage`,
    InspectUsageSchema,
    signal,
  )

export const computerOf = (host: Host, sid: string, signal?: AbortSignal) =>
  read<InspectComputer>(
    host,
    `/sessions/${encodeURIComponent(sid)}/computer`,
    InspectComputerSchema,
    signal,
  )

/** A page of events, raw: before `before` (a seq or an `earlier` cursor), of one call, or from the start. */
export function eventsOf(
  host: Host,
  sid: string,
  q: {
    before?: number | string
    callId?: string
    types?: string
    limit?: number
  },
  signal?: AbortSignal,
): Promise<InspectEventsPage> {
  const p = new URLSearchParams({ raw: 'true' })
  if (q.before !== undefined) p.set('before', String(q.before))
  if (q.callId) p.set('callId', q.callId)
  if (q.types) p.set('types', q.types)
  if (q.limit) p.set('limit', String(q.limit))
  return read(
    host,
    `/sessions/${encodeURIComponent(sid)}/events?${p.toString()}`,
    InspectEventsPageSchema,
    signal,
  )
}
