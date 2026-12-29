import { z } from 'zod'
import { apiFetch } from '@/api/client'

// Connectors (work 218, design 032): a tool server the organization added by its address, a person's own
// account at it, the tools that person chose, and where the account works.

const connectorSchema = z.object({
  id: z.string(),
  name: z.string(),
  url: z.string(),
  auth: z.enum(['none', 'header', 'oauth', 'catalogue']),
  addedBy: z.string(),
  /** The catalogue service it is, whose address is the platform's own and not worth showing. */
  catalogue: z.string().nullable().optional(),
})
export type Connector = z.infer<typeof connectorSchema>

const connectionSchema = z.object({
  id: z.string(),
  connector: z.string(),
  label: z.string(),
  account: z.object({ id: z.string(), name: z.string() }).nullable(),
  owner: z.string(),
  state: z.enum(['pending', 'review', 'connected', 'disconnected']),
  /** How many it has, as last read; `changed` are among the held. */
  tools: z.object({
    total: z.number(),
    approved: z.number(),
    changed: z.number(),
  }),
  /** What its owner does now; a string, since the platform may learn new ones. */
  next: z.object({ action: z.string(), url: z.string().nullable() }).nullable(),
})
export type Connection = z.infer<typeof connectionSchema>

const definitionSchema = z.looseObject({
  name: z.string(),
  description: z.string().optional().catch(undefined),
})
export type ToolDefinition = z.infer<typeof definitionSchema>

const toolSchema = z.object({
  name: z.string(),
  digest: z.string(),
  definition: definitionSchema,
  state: z.enum(['approved', 'held']),
  /** For a tool that changed: what was chosen before. */
  previous: z
    .object({ digest: z.string(), definition: definitionSchema })
    .nullable(),
})
export type Tool = z.infer<typeof toolSchema>

const toolsSchema = z.object({
  revision: z.number(),
  tools: z.array(toolSchema),
})
export type Tools = z.infer<typeof toolsSchema>

const pinSchema = z.object({ name: z.string(), digest: z.string() })
export type Pin = z.infer<typeof pinSchema>

const grantSchema = z.object({
  scope: z.string(),
  subject: z.string(),
  /** What a grant to others gives; the owner's own follow what they chose. */
  tools: z.array(pinSchema).nullable(),
})
/** One place an account works. */
export type Grant = z.infer<typeof grantSchema>

const BASE = '/managed-agents'

/** Every page of a list. */
async function every<T>(
  path: string,
  key: string,
  item: z.ZodType<T>,
): Promise<T[]> {
  const schema = z.object({
    [key]: z.array(item),
    nextCursor: z.string().nullable(),
  })
  const items: T[] = []
  let cursor: string | null = null
  do {
    const url = new URLSearchParams({ limit: '200' })
    if (cursor) url.set('cursor', cursor)
    const page: Record<string, unknown> = await apiFetch(
      `${BASE}${path}${path.includes('?') ? '&' : '?'}${url}`,
      undefined,
      schema,
    )
    items.push(...(page[key] as T[]))
    cursor = page.nextCursor as string | null
  } while (cursor)
  return items
}

const send = <T>(
  method: string,
  path: string,
  body?: unknown,
  schema?: z.ZodType<T>,
  retryKey?: string,
) =>
  apiFetch(
    `${BASE}${path}`,
    {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ...(retryKey ? { headers: { 'Idempotency-Key': retryKey } } : {}),
    },
    schema,
  )

export const listConnectors = () =>
  every('/connectors', 'connectors', connectorSchema)

export const addConnector = (
  body: { name: string; url: string; auth?: 'header' },
  retryKey: string,
) => send('POST', '/connectors', body, connectorSchema, retryKey)

const catalogueSchema = z.object({
  services: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      /** The organization's connector for it, once somebody added it. */
      connector: z.string().nullable(),
    }),
  ),
})
/** A service people connect without an address: the platform knows it. */
export type CatalogueService = z.infer<
  typeof catalogueSchema
>['services'][number]

export const listCatalogue = async () =>
  (await apiFetch(`${BASE}/connectors/catalogue`, undefined, catalogueSchema))
    .services

export const addFromCatalogue = (catalogue: string, retryKey: string) =>
  send('POST', '/connectors', { catalogue }, connectorSchema, retryKey)

export const removeConnector = (id: string) =>
  send('DELETE', `/connectors/${id}`)

export const listConnections = (connector: string) =>
  every(
    `/connections?connector=${encodeURIComponent(connector)}`,
    'connections',
    connectionSchema,
  )

export const getConnection = (id: string) =>
  apiFetch(`${BASE}/connections/${id}`, undefined, connectionSchema)

export const connect = (
  connector: string,
  label: string | undefined,
  retryKey: string,
) =>
  send('POST', '/connections', { connector, label }, connectionSchema, retryKey)

export const disconnect = (id: string) => send('DELETE', `/connections/${id}`)

export const getTools = (connection: string) =>
  apiFetch(`${BASE}/connections/${connection}/tools`, undefined, toolsSchema)

export const chooseTools = (
  connection: string,
  revision: number,
  digests: string[],
) =>
  send(
    'POST',
    `/connections/${connection}/tools/approve`,
    { revision, digests },
    toolsSchema,
  )

/** Agents lose these from their next use, in every place. For a tool that changed: the change is refused. */
export const takeBackTools = (connection: string, digests: string[]) =>
  send(
    'POST',
    `/connections/${connection}/tools/unapprove`,
    { digests },
    toolsSchema,
  )

// Where an account works, at a connector or at a service OpenComputer has itself (Gmail, Linear…).

export const listGrants = (connection: string) =>
  every(`/connections/${connection}/grants`, 'grants', grantSchema)

const place = ({ scope, subject }: Pick<Grant, 'scope' | 'subject'>) =>
  scope === 'everyone'
    ? 'everyone/all'
    : `${scope}/${encodeURIComponent(subject)}`

export const startMine = (connection: string) =>
  send('PUT', `/connections/${connection}/grants/user/me`, {})

/** `tools` for a connector's account; one at a service has none to choose. */
export const startEveryone = (connection: string, tools?: Pin[]) =>
  send('PUT', `/connections/${connection}/grants/everyone/all`, { tools })

export const stop = (
  connection: string,
  grant: Pick<Grant, 'scope' | 'subject'>,
) => send('DELETE', `/connections/${connection}/grants/${place(grant)}`)
