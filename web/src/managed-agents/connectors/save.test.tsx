// @vitest-environment happy-dom
// What a save sends. Each place a person can tick or untick is followed to the request it becomes:
// "only here" must never reach the platform as "in all my threads".

import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TaskDialog } from '@/components/task-dialog'
import type { Connection, Connector, Grant, Tool } from './api'
import { ServiceWhere } from './ServiceWhere'
import { ToolChanged } from './ToolChanged'
import { ToolsAndWhere } from './ToolsAndWhere'

const connector: Connector = {
  id: 'mcp_1',
  name: 'Sentry',
  url: 'https://mcp.sentry.dev/mcp',
  auth: 'oauth',
  addedBy: 'usr_dana',
}
const connection: Connection = {
  id: 'con_1',
  connector: 'mcp_1',
  label: 'Sentry',
  account: { id: 'a', name: 'dana@acme.example' },
  owner: 'usr_dana',
  state: 'connected',
  next: null,
}
const viewer = {
  id: 'usr_dana',
  admin: true,
  roleUnread: false,
  org: 'Acme',
  alone: false,
}
const tool = (name: string, state: Tool['state'], digest = name): Tool => ({
  name,
  digest,
  definition: { name, description: `About ${name}.` },
  state,
  previous: null,
})
const grant = (
  scope: string,
  subject: string,
  tools: Grant['tools'] = null,
) => ({ scope, subject, tools })
const pin = (name: string) => ({ name, digest: name })

let root: Root
let client: QueryClient
/** Every request that changes something, in order. */
let sent: string[]
let inventory: { revision: number; tools: Tool[] }
/** Requests the platform refuses, with its answer. */
let refuse: Record<string, [number, object]>

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  sent = []
  refuse = {}
  inventory = { revision: 1, tools: [] }
  vi.stubGlobal(
    'fetch',
    vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : input.toString()
      const path = url.replace(/^.*\/managed-agents/, '')
      const method = init?.method ?? 'GET'
      if (method === 'GET')
        return Promise.resolve(
          path.endsWith('/tools') ? json(200, inventory) : json(404, {}),
        )
      const body = typeof init?.body === 'string' ? init.body : ''
      const request = [method, path, body].filter(Boolean).join(' ')
      sent.push(request)
      const no = Object.entries(refuse).find(([start]) =>
        request.startsWith(start),
      )
      if (no) return Promise.resolve(json(...no[1]))
      if (path.endsWith('/tools/approve')) {
        const { digests } = JSON.parse(body) as { digests: string[] }
        inventory = {
          revision: inventory.revision + 1,
          tools: inventory.tools.map((t) =>
            digests.includes(t.digest) ? { ...t, state: 'approved' } : t,
          ),
        }
        return Promise.resolve(json(200, inventory))
      }
      return Promise.resolve(
        method === 'DELETE'
          ? new Response(null, { status: 204 })
          : json(200, {}),
      )
    }),
  )
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const el = document.createElement('div')
  document.body.append(el)
  root = createRoot(el)
})
afterEach(() => {
  act(() => root.unmount())
  document.body.replaceChildren()
  vi.unstubAllGlobals()
})

const settle = () => act(() => new Promise((done) => setTimeout(done, 20)))
async function draw(dialog: ReactNode) {
  act(() =>
    root.render(
      <QueryClientProvider client={client}>
        <TaskDialog open onOpenChange={() => {}}>
          {dialog}
        </TaskDialog>
      </QueryClientProvider>,
    ),
  )
  await settle()
}
const row = (text: string) => {
  const found = [...document.querySelectorAll('label')].find((label) =>
    label.textContent?.includes(text),
  )
  if (!found) throw new Error(`no row ${text}`)
  return found.querySelector<HTMLButtonElement>('[role=checkbox]')!
}
const tick = (text: string) => act(() => row(text).click())
const button = (text: string) =>
  [...document.querySelectorAll('button')].find((b) =>
    b.textContent?.startsWith(text),
  )
const press = async (text: string) => {
  const found = button(text)
  if (!found || found.disabled) throw new Error(`cannot press ${text}`)
  act(() => found.click())
  await settle()
}
const said = () => document.querySelector('[role=alert]')?.textContent ?? ''

const tools = (grants: Grant[], who = viewer) => (
  <ToolsAndWhere
    connector={connector}
    connection={connection}
    grants={grants}
    viewer={who}
    onLook={() => {}}
    onClose={() => {}}
  />
)
const service = (grants: Grant[], who = viewer) => (
  <ServiceWhere
    name="Linear"
    account="Dana"
    connectionId="con_lin"
    grants={grants}
    viewer={who}
    onClose={() => {}}
  />
)

const ON = 'PUT /connections/con_1/grants'
const OFF = 'DELETE /connections/con_1/grants'
const APPROVE = 'POST /connections/con_1/tools/approve'

describe('adding a connector', () => {
  beforeEach(() => {
    inventory = {
      revision: 4,
      tools: [tool('read', 'held'), tool('write', 'held')],
    }
  })

  it('approves what is ticked, at the revision shown, for the person’s own threads', async () => {
    await draw(tools([]))
    tick('write')
    await press('Add Sentry')
    expect(sent).toEqual([
      `${APPROVE} {"revision":4,"digests":["read"]}`,
      `${ON}/user/me {}`,
    ])
  })

  it('gives everyone the tools ticked, and only when that is ticked', async () => {
    await draw(tools([]))
    tick('All my threads')
    tick('Everyone at Acme')
    await press('Add Sentry')
    expect(sent).toEqual([
      `${APPROVE} {"revision":4,"digests":["read","write"]}`,
      `${ON}/everyone/all ${JSON.stringify({ tools: [pin('read'), pin('write')] })}`,
    ])
  })

  it('lists every tool of a server that has many', async () => {
    inventory.tools = Array.from({ length: 40 }, (_, i) =>
      tool(`t${i}`, 'held'),
    )
    await draw(tools([]))
    expect(document.querySelectorAll('[role=checkbox]').length).toBe(42)
    expect(document.body.textContent).toContain('40 of 40 ticked')
  })

  it('asks again when the tools changed while the person was choosing', async () => {
    await draw(tools([]))
    // The server describes one differently, and the page reads it again by itself.
    inventory = {
      revision: 5,
      tools: [tool('read', 'held'), tool('write', 'held', 'write-2')],
    }
    await act(() => client.invalidateQueries())
    await settle()
    expect(said()).toContain('changed while you were choosing')
    expect(button('Add Sentry')).toBeUndefined()
    await press('See what changed')
    expect(row('write').getAttribute('aria-checked')).toBe('false')
    expect(row('read').getAttribute('aria-checked')).toBe('true')
    await press('Add Sentry')
    expect(sent[0]).toBe(`${APPROVE} {"revision":5,"digests":["read"]}`)
  })

  it('does not offer everyone to who is no admin, or not known to be one', async () => {
    await draw(tools([], { ...viewer, admin: false }))
    expect(row('Everyone at Acme').disabled).toBe(true)
  })
})

describe('changing where a connector works', () => {
  const all = [
    grant('user', 'usr_dana'),
    grant('everyone', 'org', [pin('read')]),
    grant('session', 'cs_1'),
    grant('session', 'cs_2'),
    grant('bot', 'cs_bot'),
  ]
  beforeEach(() => {
    inventory = {
      revision: 1,
      tools: [tool('read', 'approved'), tool('write', 'held')],
    }
  })

  it.each([
    ['All my threads', [`${OFF}/user/me`]],
    ['Everyone at Acme', [`${OFF}/everyone/all`]],
    ['2 single threads', [`${OFF}/session/cs_1`, `${OFF}/session/cs_2`]],
  ])(
    'unticking %s stops it there and nowhere else',
    async (place, requests) => {
      await draw(tools(all))
      tick(place)
      await press('Save')
      expect(sent).toEqual(requests)
    },
  )

  it('takes away before it gives, and says what was done when it stops halfway', async () => {
    refuse[APPROVE] = [503, { error: { message: 'Try again shortly.' } }]
    await draw(tools(all))
    tick('Everyone at Acme')
    tick('write')
    await press('Save')
    expect(sent).toEqual([
      `${OFF}/everyone/all`,
      `${APPROVE} {"revision":1,"digests":["write"]}`,
    ])
    expect(said()).toContain(
      'Saved: everyone at Acme, off. Not saved: the tool you ticked.',
    )
  })
})

describe('where a built-in account works', () => {
  const PATH = '/computer/service-connections'

  it('turning it on for everyone names the account', async () => {
    await draw(service([]))
    expect(row('All my threads').disabled).toBe(true)
    tick('Everyone at Acme')
    await press('Save')
    expect(sent).toEqual([`POST ${PATH} {"connectionId":"con_lin"}`])
  })

  it.each([
    ['All my threads', 'user', 'usr_dana'],
    ['Everyone at Acme', 'everyone', ''],
    ['1 single thread', 'session', 'cs_1'],
  ])(
    'unticking %s takes back that one grant',
    async (place, scope, subject) => {
      await draw(
        service([
          grant('user', 'usr_dana'),
          grant('everyone', ''),
          grant('session', 'cs_1'),
        ]),
      )
      tick(place)
      await press('Save')
      expect(sent).toEqual([
        `DELETE ${PATH} ${JSON.stringify({ connectionId: 'con_lin', scope, subject })}`,
      ])
    },
  )

  it('says when nothing was saved', async () => {
    refuse[`POST ${PATH}`] = [403, { error: { message: 'Only an admin.' } }]
    await draw(service([]))
    tick('Everyone at Acme')
    await press('Save')
    expect(said()).toBe('Nothing was saved. Only an admin.')
  })
})

describe('a tool its server changed', () => {
  it('shows the words that were taken out', async () => {
    const now = tool('rm', 'held', 'rm-2')
    now.definition.description = 'delete files.'
    now.previous = {
      digest: 'rm',
      definition: { name: 'rm', description: 'Never delete files.' },
    }
    await draw(
      <ToolChanged
        connector={connector}
        connection={connection}
        grants={[]}
        inventory={{ revision: 1, tools: [now] }}
        onClose={() => {}}
      />,
    )
    expect(document.querySelector('del')?.textContent).toBe('Never')
    expect(document.querySelector('mark')).toBeNull()
  })
})
