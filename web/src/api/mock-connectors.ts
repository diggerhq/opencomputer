// Preview data for the tools and accounts on Connections (serverless-agents-ws work 218): the
// connectors the organization added, the reader's accounts at them, their tools and where they work.
//
// `?connectors=` picks a scenario: default (one that works widely, one with a changed tool, one not
// connected), empty (nothing added, no accounts), member (the reader is no admin), error (the
// connectors cannot be read), trouble (Fieldnotes changes its tool again under the first answer, and
// nothing can be turned on, after which where accounts work cannot be read for eight seconds). A server added by address signs in after four seconds; an address with
// "key" in it takes a key, one with "open" neither, and one with "down" does not answer.

import { ApiError } from './errors'

const ME = 'user_2abc'
const ORG = 'org_digger'

const scenario = () =>
  new URLSearchParams(window.location.search).get('connectors') ?? 'default'

type Def = { name: string; description: string; inputSchema: object }
type Held = {
  name: string
  digest: string
  definition: Def
  state: 'approved' | 'held'
  previous: { digest: string; definition: Def } | null
}
type Place = {
  scope: string
  subject: string
  tools: { name: string; digest: string }[] | null
}

const tool = (
  name: string,
  description: string,
  state: Held['state'] = 'approved',
): Held => ({
  name,
  digest: `sha256:${name}`,
  definition: { name, description, inputSchema: { type: 'object' } },
  state,
  previous: null,
})

const sentry = (state: Held['state']) => [
  tool('search_issues', 'Find issues by project, status or text.', state),
  tool('get_issue', 'Read one issue with its events and stack traces.', state),
  tool('list_projects', 'List the projects you can see.', state),
  tool('list_releases', 'List the releases of a project.', state),
  tool('find_releases', 'Find the release a commit shipped in.', state),
  tool('update_issue', 'Assign, resolve or ignore an issue.', state),
  ...(scenario() === 'many' ? many(state) : []),
]

/** `?connectors=many`: a server with forty tools, one of them long in the telling. */
const many = (state: Held['state']) =>
  Array.from({ length: 34 }, (_, i) =>
    tool(
      `query_dataset_${i + 1}`,
      i
        ? 'Run a saved query and read its rows.'
        : 'Run a query over events, spans or logs and read its rows. Give the dataset, the fields to group by, the filters and a time range. Results are cut at a thousand rows; ask for fewer fields or a shorter range when that happens. Prefer a saved query when one answers the question, and say which one you used.',
      state,
    ),
  )

const notesTools = (): Held[] => {
  const before = tool(
    'create_comment',
    'Write a comment on an issue. The comment is shown under your name.',
  )
  return [
    tool('list_pages', 'List the pages in a space.'),
    tool('read_page', 'Read a page with its comments.'),
    {
      ...before,
      digest: 'sha256:create_comment-2',
      state: 'held',
      definition: {
        ...before.definition,
        description:
          'Write a comment on an issue or a page. The comment is shown under your name, and everyone who follows it gets an email.',
      },
      previous: { digest: before.digest, definition: before.definition },
    },
  ]
}

interface Account {
  id: string
  connector: string
  label: string
  account: { id: string; name: string } | null
  owner: string
  state: 'pending' | 'review' | 'connected' | 'disconnected'
  next: { action: string; url: string | null; expiresAt: string | null } | null
  tools: Held[]
  revision: number
  places: Place[]
  since: number
}

const connector = (id: string, name: string, url: string, auth = 'oauth') => ({
  id,
  name,
  url,
  auth,
  addedBy: ME,
  createdAt: new Date().toISOString(),
})

const account = (
  id: string,
  of: string,
  name: string,
  tools: Held[],
  places: Place[],
): Account => ({
  id,
  connector: of,
  label: name,
  account: { id, name },
  owner: ME,
  state: 'connected',
  next: null,
  tools,
  revision: 3,
  places,
  since: Date.now(),
})

const mine = { scope: 'user', subject: ME, tools: null }
const pins = (tools: Held[]) =>
  tools.map(({ name, digest }) => ({ name, digest }))

function initial(): Data {
  if (scenario() === 'empty')
    return { connectors: [], accounts: [], services: {} }
  const chosen = [
    ...sentry('approved'),
    tool('delete_project', 'Delete a project and its issues.', 'held'),
  ]
  return {
    connectors: [
      connector('mcp_sentry', 'Sentry', 'https://mcp.sentry.dev/mcp'),
      connector('mcp_notes', 'Fieldnotes', 'https://mcp.fieldnotes.example/'),
      connector('mcp_stripe', 'Stripe', 'https://mcp.stripe.com/'),
    ],
    accounts: [
      account('con_sentry', 'mcp_sentry', 'dana@acme.example', chosen, [
        mine,
        { scope: 'session', subject: 'cs_1', tools: null },
        ...(scenario() === 'member'
          ? []
          : [
              {
                scope: 'everyone',
                subject: ORG,
                tools: pins(sentry('approved')),
              },
            ]),
      ]),
      account('con_notes', 'mcp_notes', 'dana@acme.example', notesTools(), [
        mine,
      ]),
    ],
    // OpenComputer's own services: where each account works, by its id.
    services: { connection_google_preview: [mine] },
  }
}

interface Data {
  connectors: ReturnType<typeof connector>[]
  accounts: Account[]
  services: Record<string, Place[]>
}
let data: Data | undefined

/** An account as the platform answers it; one that signs in is done four seconds later. */
function shown(a: Account) {
  if (a.state === 'pending' && Date.now() - a.since > 4000) {
    a.state = 'review'
    a.next = null
    a.account = { id: a.id, name: 'dana@acme.example' }
  }
  return {
    id: a.id,
    connector: a.connector,
    label: a.label,
    account: a.account,
    owner: a.owner,
    state: a.state,
    next: a.next,
    tools: {
      total: a.tools.length,
      approved: a.tools.filter((t) => t.state === 'approved').length,
      held: a.tools.filter((t) => t.state === 'held').length,
      changed: a.tools.filter((t) => t.previous).length,
    },
    createdAt: new Date(a.since).toISOString(),
  }
}

/** `?connectors=trouble`: until when grants cannot be read. */
let unreadUntil = 0
function failToTurnOn(): never {
  unreadUntil = Date.now() + 8000
  throw new ApiError('Try again shortly.', 503)
}
/** `?connectors=trouble`: its server describes the held tool differently once more. */
function changeAgain(a: Account) {
  a.revision++
  a.tools = a.tools.map((t) =>
    t.previous
      ? {
          ...t,
          digest: `${t.digest}-again`,
          definition: {
            ...t.definition,
            description:
              'Write a comment on an issue, a page or a whole space. Everyone in the space gets an email.',
          },
        }
      : t,
  )
}

const missing = () => new ApiError('Not found', 404)

/** A few of the platform's catalogue; one added from it signs in like any other. */
const CATALOGUE = [
  ['asana', 'Asana'],
  ['attio', 'Attio'],
  ['calendly', 'Calendly'],
  ['clickup', 'ClickUp'],
  ['confluence', 'Confluence'],
  ['figma', 'Figma'],
  ['hubspot', 'HubSpot'],
  ['jira', 'Jira'],
  ['notion', 'Notion'],
  ['salesforce', 'Salesforce'],
  ['zoom', 'Zoom'],
]

export function connectorsMock(
  path: string,
  method: string,
  body: RequestInit['body'],
): unknown {
  const [route = '', query = ''] = path.split('?')
  if (scenario() === 'member' && route.endsWith('/members') && method === 'GET')
    return [{ id: ME, email: 'igor@digger.dev', name: 'Igor', role: 'member' }]
  if (
    scenario() === 'empty' &&
    path === '/managed-agents/connections' &&
    method === 'GET'
  )
    return { connections: [] }
  const at = route.match(
    /^\/managed-agents\/(connectors|connections)(?:\/([^/]+))?(?:\/(tools|grants)(?:\/(.+))?)?$/,
  )
  if (!at) return undefined
  const [, kind, id, part, rest] = at
  const params = new URLSearchParams(query)
  if (kind === 'connections' && !id && method === 'GET' && !params.size)
    return undefined
  const d = (data ??= initial())
  const sent = (typeof body === 'string' ? JSON.parse(body) : {}) as Record<
    string,
    unknown
  >

  if (kind === 'connectors') {
    if (scenario() === 'error') throw new ApiError('Unavailable', 503)
    const atCatalogue = (entry: string) =>
      d.connectors.find((c) => c.url === `https://catalogue.invalid/${entry}`)
    if (id === 'catalogue')
      return {
        services: CATALOGUE.map(([entry, name]) => ({
          id: entry,
          name,
          connector: atCatalogue(entry)?.id ?? null,
        })),
      }
    if (method === 'POST' && typeof sent.catalogue === 'string') {
      const entry = CATALOGUE.find(([e]) => e === sent.catalogue)
      if (!entry) throw new ApiError('No such service.', 400, 'invalid_request')
      const there = atCatalogue(entry[0])
      if (there) return there
      const added = {
        ...connector(
          `mcp_${d.connectors.length}`,
          entry[1],
          `https://catalogue.invalid/${entry[0]}`,
          'catalogue',
        ),
        catalogue: entry[0],
      }
      d.connectors.push(added)
      return added
    }
    if (method === 'POST') {
      const url = String(sent.url)
      if (url.includes('down'))
        throw new ApiError(
          'The server did not answer.',
          502,
          'server_unreachable',
        )
      const auth = url.includes('key')
        ? 'header'
        : url.includes('open')
          ? 'none'
          : 'oauth'
      const added = connector(
        `mcp_${d.connectors.length}`,
        String(sent.name),
        url,
        auth,
      )
      d.connectors.push(added)
      return added
    }
    if (method === 'DELETE') {
      if (d.accounts.some((a) => a.connector === id))
        throw new ApiError('Accounts use it.', 409, 'connector_in_use')
      d.connectors = d.connectors.filter((c) => c.id !== id)
      return null
    }
    return { connectors: d.connectors, nextCursor: null }
  }

  if (!id) {
    if (method === 'GET')
      return {
        connections: d.accounts
          .filter((a) => a.connector === params.get('connector'))
          .map(shown),
        nextCursor: null,
      }
    const of = d.connectors.find((c) => c.id === sent.connector)
    if (!of) return undefined
    const open = of.auth === 'none'
    const made: Account = {
      ...account(`con_${d.accounts.length}`, of.id, '', sentry('held'), []),
      label: typeof sent.label === 'string' ? sent.label : of.name,
      account: null,
      state: open ? 'review' : 'pending',
      revision: 1,
      next: open
        ? null
        : {
            action: of.auth === 'header' ? 'enter_header' : 'sign_in',
            url: 'https://example.com/sign-in',
            expiresAt: null,
          },
    }
    d.accounts.push(made)
    return shown(made)
  }

  if (part === 'grants') {
    const own = d.accounts.find((x) => x.id === id)
    const places = own?.places ?? (d.services[id] ??= [])
    const [scope = '', subject = ''] = (rest ?? '').split('/')
    if (method === 'GET') {
      if (Date.now() < unreadUntil) throw new ApiError('Unavailable', 503)
      return { grants: places, nextCursor: null }
    }
    if (method === 'PUT' && scenario() === 'trouble') failToTurnOn()
    if (method === 'PUT' && scope === 'everyone' && scenario() === 'member')
      throw new ApiError('Only an admin.', 403, 'forbidden')
    const left = places.filter(
      (p) =>
        p.scope !== scope || (scope === 'session' && p.subject !== subject),
    )
    if (method === 'DELETE' && left.length === places.length) throw missing()
    const place: Place = {
      scope,
      subject: scope === 'user' ? ME : ORG,
      tools:
        own && scope === 'everyone' ? (sent.tools as Place['tools']) : null,
    }
    if (method === 'PUT') left.push(place)
    if (own) own.places = left
    else d.services[id] = left
    return method === 'PUT' ? place : { stillReachedBy: left }
  }
  const a = d.accounts.find((x) => x.id === id)
  if (!a) {
    // The accounts at OpenComputer's own services are answered elsewhere.
    if (method !== 'GET') return undefined
    throw missing()
  }
  if (part === 'tools') {
    if (method === 'POST') {
      const digests = sent.digests as string[]
      const back = rest === 'unapprove'
      if (!back && scenario() === 'trouble') {
        if (!a.tools.some((t) => t.previous)) failToTurnOn()
        if (a.revision === 3) {
          changeAgain(a)
          throw new ApiError('The tools have changed.', 409, 'revision_moved')
        }
      }
      if (!back && sent.revision !== a.revision)
        throw new ApiError('The tools have changed.', 409, 'revision_moved')
      // A changed tool is taken back by what was chosen, or by what it says now.
      const named = a.tools.filter(
        (t) =>
          digests.includes(t.digest) ||
          (back && !!t.previous && digests.includes(t.previous.digest)),
      )
      if (named.length < digests.length)
        throw new ApiError('Not among the tools.', 400, 'invalid_request')
      a.tools = a.tools.map((t) =>
        named.includes(t)
          ? { ...t, state: back ? 'held' : 'approved', previous: null }
          : t,
      )
      if (back)
        for (const place of a.places)
          place.tools =
            place.tools?.filter(
              ({ name }) => !named.some((t) => t.name === name),
            ) ?? null
      a.state = 'connected'
    }
    return { revision: a.revision, tools: a.tools }
  }
  if (method === 'DELETE') {
    d.accounts = d.accounts.filter((x) => x !== a)
    return { ...shown(a), state: 'disconnected' }
  }
  return shown(a)
}
