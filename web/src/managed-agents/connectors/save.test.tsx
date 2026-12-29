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
import { SignIn } from './SignIn'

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
  tools: { total: 2, approved: 1, changed: 0 },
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
/** Where the account works, and whether who asks is an admin, as the platform has it. */
let places: Grant[]
let admin: boolean
/** Requests the platform refuses, with its answer. */
let refuse: Record<string, [number, object]>

const no = (status: number, code: string, message: string) =>
  json(status, { error: { code, message } })
const NOT_AMONG = 'digests names a definition that is not among the tools.'

/** What the platform answers to tools chosen or taken back: services/managed-agents/src/edge/connectors. */
function answerTools(
  back: boolean,
  sent: { revision?: number; digests: string[] },
) {
  const { digests } = sent
  if (!back && sent.revision !== inventory.revision)
    return no(
      409,
      'revision_moved',
      'The tools have changed since they were read. Read them again.',
    )
  const names = (t: Tool) => [
    t.digest,
    ...(back && t.previous ? [t.previous.digest] : []),
  ]
  if (!digests.every((d) => inventory.tools.some((t) => names(t).includes(d))))
    return no(400, 'invalid_request', NOT_AMONG)
  inventory = {
    ...inventory,
    tools: inventory.tools.map((t) =>
      names(t).some((d) => digests.includes(d))
        ? { ...t, state: back ? 'held' : 'approved', previous: null }
        : t,
    ),
  }
  return json(200, inventory)
}

/** The same for a place turned on or off. */
function answerPlace(method: string, path: string, body: string) {
  const [, connection, scope, named] =
    /^\/connections\/([^/]+)\/grants\/([^/]+)\/([^/]+)$/.exec(path) ?? []
  const at = (g: Grant) =>
    g.scope === scope &&
    (scope === 'everyone' ||
      g.subject === (named === 'me' ? 'usr_dana' : named))
  if (method === 'DELETE') {
    if (!places.some(at)) return no(404, 'not_found', 'Grant not found.')
    places = places.filter((g) => !at(g))
    return json(200, { stillReachedBy: places })
  }
  if (scope === 'everyone' && !admin)
    return no(
      403,
      'forbidden',
      'Only an admin grants a connection to everyone.',
    )
  const { tools = null } = JSON.parse(body) as { tools?: Grant['tools'] }
  const chosen = inventory.tools.filter((t) => t.state === 'approved')
  if (connection === 'con_1' && !chosen.length)
    return no(
      409,
      'connection_not_connected',
      'The connection has no approved tools yet, or is disconnected.',
    )
  if (tools?.some((pin) => !chosen.some((t) => t.digest === pin.digest)))
    return no(
      409,
      'tool_not_approved',
      'Only definitions that are approved now can be granted.',
    )
  const made = grant(scope ?? '', scope === 'everyone' ? '' : 'usr_dana', tools)
  places = [...places.filter((g) => !at(g)), made]
  return json(200, made)
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  sent = []
  refuse = {}
  places = []
  admin = true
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
      const refused = Object.entries(refuse).find(([start]) =>
        request.startsWith(start),
      )
      if (refused) return Promise.resolve(json(...refused[1]))
      const tools = /\/tools\/(un)?approve$/.exec(path)
      return Promise.resolve(
        tools
          ? answerTools(!!tools[1], JSON.parse(body) as { digests: string[] })
          : answerPlace(method, path, body),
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

/** Until nothing is being read or sent, however slow the machine. */
const settle = () =>
  act(async () => {
    const pause = () => new Promise((done) => setTimeout(done, 10))
    do await pause()
    while (client.isFetching() || client.isMutating())
    await pause()
  })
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
  return document.getElementById(found.htmlFor) as HTMLButtonElement
}
const tick = (text: string) => act(() => row(text).click())
const button = (text: string) =>
  [...document.querySelectorAll('button')].find((b) =>
    b.textContent?.startsWith(text),
  )
const isTicked = (text: string) =>
  row(text).getAttribute('aria-checked') === 'true'
/** The server lists other tools, and the page reads them again by itself. */
const moves = async (revision: number, tools: Tool[]) => {
  inventory = { revision, tools }
  await act(() => client.invalidateQueries())
  await settle()
}
const press = async (text: string) => {
  const found = button(text)
  if (!found || found.disabled) throw new Error(`cannot press ${text}`)
  act(() => found.click())
  await settle()
}
const said = () => document.querySelector('[role=alert]')?.textContent ?? ''

/** As the page has it: `read` is null when where it works could not be read. */
const tools = (
  read: Grant[] | null,
  who = viewer,
  state: Connection['state'] = 'connected',
) => {
  if (read) places = read
  admin = who.admin
  return (
    <ToolsAndWhere
      connector={connector}
      connection={{ ...connection, state }}
      grants={read ?? places}
      unread={!read}
      viewer={who}
      onLook={() => {}}
      onReread={reread}
      onClose={() => {}}
    />
  )
}
const service = (read: Grant[] | null, who = viewer) => {
  if (read) places = read
  admin = who.admin
  return (
    <ServiceWhere
      name="Linear"
      account="Dana"
      connectionId="con_lin"
      grants={read}
      viewer={who}
      onReread={reread}
      onClose={() => {}}
    />
  )
}
const reread = vi.fn()

const ON = 'PUT /connections/con_1/grants'
const OFF = 'DELETE /connections/con_1/grants'
const APPROVE = 'POST /connections/con_1/tools/approve'
const TAKE_BACK = 'POST /connections/con_1/tools/unapprove'

/** Signed in, and its tools not chosen yet. */
const added = (who = viewer) => tools([], who, 'review')

describe('adding a connector', () => {
  beforeEach(() => {
    inventory = {
      revision: 4,
      tools: [tool('read', 'held'), tool('write', 'held')],
    }
  })

  it('approves what is ticked, at the revision shown, for the person’s own threads', async () => {
    await draw(added())
    tick('write')
    await press('Add Sentry')
    expect(sent).toEqual([
      `${APPROVE} {"revision":4,"digests":["read"]}`,
      `${ON}/user/me {}`,
    ])
  })

  it('gives everyone the tools ticked, and only when that is ticked', async () => {
    await draw(added())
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
    await draw(added())
    expect(document.querySelectorAll('[role=checkbox]').length).toBe(42)
    expect(document.body.textContent).toContain('40 of 40 ticked')
  })

  it('asks again when the tools changed while the person was choosing', async () => {
    await draw(added())
    await moves(5, [tool('read', 'held'), tool('write', 'held', 'write-2')])
    expect(said()).toContain('changed while you were choosing')
    expect(button('Add Sentry')).toBeUndefined()
    await press('See what changed')
    expect(isTicked('write')).toBe(false)
    expect(isTicked('read')).toBe(true)
    await press('Add Sentry')
    expect(sent[0]).toBe(`${APPROVE} {"revision":5,"digests":["read"]}`)
  })

  it('never ticks by itself what was new, however often the tools change', async () => {
    await draw(added())
    const write = tool('write', 'held', 'write-2')
    await moves(5, [tool('read', 'held'), write])
    await press('See what changed')
    await moves(6, [
      tool('read', 'held', 'read-2'),
      write,
      tool('list', 'held'),
    ])
    await press('See what changed')
    expect(['read', 'write', 'list'].filter(isTicked)).toEqual([])
    tick('list')
    await press('Add Sentry')
    expect(sent[0]).toBe(`${APPROVE} {"revision":6,"digests":["list"]}`)
  })

  it('does not keep the tick of a tool that changed and changed back', async () => {
    const write = tool('write', 'held')
    await draw(added())
    tick('write')
    tick('write')
    await moves(5, [tool('read', 'held'), tool('write', 'held', 'write-2')])
    await press('See what changed')
    await moves(6, [tool('read', 'held'), write])
    await press('See what changed')
    expect(isTicked('write')).toBe(false)
  })

  it('does not carry a tick over to words that were not read', async () => {
    inventory.tools = [tool('read', 'held'), tool('write', 'held')]
    await draw(added())
    tick('write')
    tick('write')
    await moves(5, [tool('read', 'held'), tool('write', 'held', 'write-2')])
    await press('See what changed')
    expect(isTicked('write')).toBe(false)
  })

  it('gives everyone only the tools ticked', async () => {
    await draw(added())
    tick('write')
    tick('Everyone at Acme')
    await press('Add Sentry')
    expect(sent[sent.length - 1]).toBe(
      `${ON}/everyone/all ${JSON.stringify({ tools: [pin('read')] })}`,
    )
  })

  it('does not offer everyone to who is no admin, or not known to be one', async () => {
    await draw(added({ ...viewer, admin: false }))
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
    ['All my threads', [`${OFF}/user/usr_dana`]],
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

  // The grants are read again while the dialog is open, and somebody else may have changed them.
  it.each([
    ['on', [], [grant('everyone', 'org', [pin('read')])]],
    ['off', [grant('everyone', 'org', [pin('read')])], []],
  ])(
    'sends nothing about everyone when that was turned %s elsewhere',
    async (_, had, has) => {
      await draw(tools(had))
      tick('All my threads')
      await draw(tools(has))
      expect(isTicked('Everyone at Acme')).toBe(has.length > 0)
      await press('Save')
      expect(sent).toEqual([`${ON}/user/me {}`])
    },
  )

  it('takes a place ticked and unticked again for no change', async () => {
    await draw(tools([]))
    tick('Everyone at Acme')
    tick('Everyone at Acme')
    await draw(tools([grant('everyone', 'org', [pin('read')])]))
    tick('All my threads')
    await press('Save')
    expect(sent).toEqual([`${ON}/user/me {}`])
  })

  describe('when everyone has fewer tools than were chosen', () => {
    beforeEach(() => {
      inventory.tools = [tool('read', 'approved'), tool('write', 'approved')]
    })
    const more = 'Give them all 2 tools'

    it('leaves what they have alone when something else is changed', async () => {
      await draw(tools(all))
      expect(document.body.textContent).toContain('They have 1 of these 2')
      expect(button('Save')!.disabled).toBe(true)
      tick('All my threads')
      await press('Save')
      expect(sent).toEqual([`${OFF}/user/usr_dana`])
    })

    it('leaves it alone when a tool is added', async () => {
      inventory.tools = [tool('read', 'approved'), tool('write', 'held')]
      await draw(tools(all))
      tick('write')
      await press('Save')
      expect(sent).toEqual([`${APPROVE} {"revision":1,"digests":["write"]}`])
    })

    it('gives them the rest when that is ticked', async () => {
      await draw(tools(all))
      tick(more)
      await press('Save')
      expect(sent).toEqual([
        `${ON}/everyone/all ${JSON.stringify({ tools: [pin('read'), pin('write')] })}`,
      ])
    })

    it('offers that to an admin only', async () => {
      await draw(tools(all, { ...viewer, admin: false }))
      expect(() => row(more)).toThrow()
      expect(document.body.textContent).toContain('Only an admin can give them')
    })
  })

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

describe('taking a tool back', () => {
  beforeEach(() => {
    inventory = {
      revision: 1,
      tools: [
        tool('read', 'approved'),
        tool('write', 'approved'),
        tool('list', 'held'),
      ],
    }
  })

  it('takes back what is unticked before it adds what is ticked', async () => {
    await draw(tools([]))
    tick('write')
    tick('list')
    await press('Save')
    expect(sent).toEqual([
      `${TAKE_BACK} {"digests":["write"]}`,
      `${APPROVE} {"revision":1,"digests":["list"]}`,
    ])
  })

  it('adds nothing when taking one back failed', async () => {
    refuse[TAKE_BACK] = [503, { error: { message: 'Try again shortly.' } }]
    await draw(tools([grant('user', 'usr_dana')]))
    tick('write')
    tick('list')
    tick('All my threads')
    await press('Save')
    expect(sent).toEqual([
      `${OFF}/user/usr_dana`,
      `${TAKE_BACK} {"digests":["write"]}`,
    ])
    expect(said()).toBe(
      'Saved: all your threads, off. Not saved: the tool you unticked; the tool you ticked. Try again in a moment.',
    )
    // What was done is so on the screen, and only the rest is sent again.
    refuse = {}
    sent = []
    await draw(tools(places))
    expect(isTicked('All my threads')).toBe(false)
    await press('Save')
    expect(sent).toEqual([
      `${TAKE_BACK} {"digests":["write"]}`,
      `${APPROVE} {"revision":1,"digests":["list"]}`,
    ])
  })

  it('ticks nothing by itself when every tool was taken back', async () => {
    inventory.tools = [tool('read', 'held'), tool('write', 'held')]
    await draw(tools([]))
    expect(['read', 'write'].filter(isTicked)).toEqual([])
    expect(button('Save')!.disabled).toBe(true)
  })
})

describe('where a built-in account works', () => {
  const PATH = '/connections/con_lin/grants'

  // It has no tools, so naming any would be refused.
  it.each([
    ['All my threads', 'user/me'],
    ['Everyone at Acme', 'everyone/all'],
  ])('ticking %s turns on that alone', async (place, path) => {
    await draw(service([]))
    tick(place)
    await press('Save')
    expect(sent).toEqual([`PUT ${PATH}/${path} {}`])
  })

  it('takes away before it gives', async () => {
    await draw(service([grant('user', 'usr_dana')]))
    tick('Everyone at Acme')
    tick('All my threads')
    await press('Save')
    expect(sent.map((request) => request.split(' ')[0])).toEqual([
      'DELETE',
      'PUT',
    ])
  })

  it('leaves everyone alone when it was off and something else is changed', async () => {
    await draw(service([grant('user', 'usr_dana')]))
    tick('All my threads')
    await press('Save')
    expect(sent).toEqual([`DELETE ${PATH}/user/usr_dana`])
  })

  it.each([
    ['on', false, true],
    ['off', true, false],
  ])(
    'sends nothing about everyone when that was turned %s elsewhere',
    async (_, before, after) => {
      const grants = (everyone: boolean) => [
        grant('user', 'usr_dana'),
        ...(everyone ? [grant('everyone', '')] : []),
      ]
      await draw(service(grants(before)))
      tick('All my threads')
      await draw(service(grants(after)))
      await press('Save')
      expect(sent).toEqual([`DELETE ${PATH}/user/usr_dana`])
    },
  )

  it('leaves everyone alone when it was on and something else is changed', async () => {
    await draw(service([grant('user', 'usr_dana'), grant('everyone', '')]))
    tick('All my threads')
    await press('Save')
    expect(sent).toEqual([`DELETE ${PATH}/user/usr_dana`])
  })

  it.each([
    ['All my threads', 'user/usr_dana'],
    ['Everyone at Acme', 'everyone/all'],
    ['1 single thread', 'session/cs_1'],
  ])('unticking %s takes back that one grant', async (place, path) => {
    await draw(
      service([
        grant('user', 'usr_dana'),
        grant('everyone', ''),
        grant('session', 'cs_1'),
      ]),
    )
    tick(place)
    await press('Save')
    expect(sent).toEqual([`DELETE ${PATH}/${path}`])
  })

  it('keeps what was saved on the screen when it cannot be read again', async () => {
    refuse[`PUT ${PATH}`] = [503, { error: { message: 'Try again shortly.' } }]
    await draw(service([grant('user', 'usr_dana')]))
    tick('All my threads')
    tick('Everyone at Acme')
    await press('Save')
    const line =
      'Saved: all your threads, off. Not saved: everyone at Acme, on. Try again in a moment.'
    await draw(service(null))
    expect(said()).toBe(`${line} Where it works can’t be read right now.`)
    expect(button('Save')).toBeUndefined()
    await press('Try again')
    expect(reread).toHaveBeenCalled()
    await draw(service(places))
    expect(said()).toBe(line)
    refuse = {}
    sent = []
    await press('Save')
    expect(sent).toEqual([`PUT ${PATH}/everyone/all {}`])
  })

  it('says when nothing was saved', async () => {
    refuse[`PUT ${PATH}`] = [403, { error: { message: 'Raw words.' } }]
    await draw(service([]))
    tick('Everyone at Acme')
    await press('Save')
    expect(said()).toBe('Nothing was saved. You’re not allowed to change this.')
  })

  it('follows what is read, and holds the last of it while nothing can be', async () => {
    await draw(service([]))
    expect(isTicked('All my threads')).toBe(false)
    await draw(service([grant('user', 'usr_dana')]))
    expect(isTicked('All my threads')).toBe(true)
    await draw(service(null))
    expect(isTicked('All my threads')).toBe(true)
  })
})

describe('a tool its server changed', () => {
  /** Chosen as “Never delete files.”, and described differently since. */
  const rm = (digest: string, description: string): Tool => ({
    ...tool('rm', 'held', digest),
    definition: { name: 'rm', description },
    previous: {
      digest: 'rm',
      definition: { name: 'rm', description: 'Never delete files.' },
    },
  })
  const close = vi.fn()
  const look = () =>
    draw(
      <ToolChanged
        connector={connector}
        connection={connection}
        grants={[]}
        inventory={inventory}
        onClose={close}
      />,
    )
  beforeEach(() => {
    close.mockReset()
    inventory = { revision: 1, tools: [rm('rm-2', 'delete files.')] }
  })
  /** The server changes its tools, and the page has not read that yet. */
  const changes = (...tools: Tool[]) => {
    inventory = { revision: inventory.revision + 1, tools }
  }
  const text = () => document.body.textContent
  /** Pressed by who has had the words before them for a moment. */
  const useIt = async () => {
    const until = Date.now() + 4000
    while (button('Use the new one')?.disabled && Date.now() < until)
      await act(() => new Promise((done) => setTimeout(done, 50)))
    await press('Use the new one')
  }

  it('shows a change that is read only after it was opened', async () => {
    const [changed] = inventory.tools
    inventory.tools = [tool('rm', 'approved')]
    await look()
    expect(text()).toContain('Its tools are as you chose them.')
    changes(changed)
    await look()
    expect(document.querySelector('del')?.textContent).toBe('Never')
    await useIt()
    expect(sent).toEqual([`${APPROVE} {"revision":2,"digests":["rm-2"]}`])
    expect(close).toHaveBeenCalled()
  })

  it('takes no second click for a yes to words that just came', async () => {
    await look()
    changes(rm('rm-3', 'delete everything.'))
    await look()
    const first = button('See what changed')!
    act(() => first.click())
    act(() => {
      first.click()
      button('Use the new one')!.click()
    })
    await settle()
    expect(text()).toContain('delete everything.')
    expect(sent).toEqual([])
    await useIt()
    expect(sent).toEqual([`${APPROVE} {"revision":2,"digests":["rm-3"]}`])
  })

  it('asks to look again when what was chosen is not what it was', async () => {
    await look()
    const [now] = inventory.tools
    changes({ ...now, previous: { ...now.previous!, digest: 'rm-1' } })
    await look()
    expect(said()).toContain('changed this tool again')
    expect(button('Use the new one')).toBeUndefined()
    await press('Keep it off')
    expect(said()).toBe(
      'Sentry changed this tool again while you were reading. Nothing was saved.',
    )
    await press('See what changed')
    await press('Keep it off')
    expect(sent[1]).toBe(`${TAKE_BACK} {"digests":["rm-1"]}`)
  })

  it('shows the words that were taken out', async () => {
    await look()
    expect(document.querySelector('del')?.textContent).toBe('Never')
    expect(document.querySelector('mark')).toBeNull()
  })

  it('keeps it off even when it changed again unseen', async () => {
    await look()
    changes(rm('rm-3', 'delete everything.'))
    await press('Keep it off')
    expect(sent).toEqual([`${TAKE_BACK} {"digests":["rm"]}`])
    expect(inventory.tools[0]).toMatchObject({ state: 'held', previous: null })
    expect(close).toHaveBeenCalled()
  })

  it('never uses, or shows unasked, words that came while the person read', async () => {
    await look()
    changes(rm('rm-3', 'delete everything.'))
    await useIt()
    expect(sent).toEqual([`${APPROVE} {"revision":1,"digests":["rm-2"]}`])
    await look()
    expect(said()).toBe(
      'Sentry changed this tool again while you were reading. Nothing was saved.',
    )
    expect(text()).not.toContain('delete everything.')
    expect(button('Use the new one')).toBeUndefined()
    await press('See what changed')
    expect(text()).toContain('delete everything.')
    expect(said()).toBe('')
    await useIt()
    expect(sent[1]).toBe(`${APPROVE} {"revision":2,"digests":["rm-3"]}`)
    expect(close).toHaveBeenCalled()
  })

  it('asks to choose again when only another tool changed', async () => {
    await look()
    changes(...inventory.tools, tool('list', 'held'))
    await useIt()
    await look()
    expect(said()).toContain('Nothing was saved, so choose again.')
    await useIt()
    expect(sent[1]).toBe(`${APPROVE} {"revision":2,"digests":["rm-2"]}`)
  })

  it('says it in our words when it was settled somewhere else', async () => {
    await look()
    changes(tool('rm', 'approved', 'rm-3'))
    await press('Keep it off')
    expect(said()).toContain('Nothing was saved, so choose again.')
    await look()
    expect(said()).toBe(
      'Sentry’s tools changed while you were reading. Nothing was saved.',
    )
    expect(button('Keep it off')).toBeUndefined()
    await press('See what changed')
    expect(text()).toContain('Its tools are as you chose them.')
  })

  it.each([
    [409, 'connection_not_connected', 'isn’t connected any more'],
    [404, 'not_found', 'isn’t connected any more'],
    [403, 'forbidden', 'You’re not allowed to change this.'],
    [503, 'unavailable', 'Nothing was saved. Try again in a moment.'],
  ])('puts a %s in our words', async (status, code, words) => {
    refuse[TAKE_BACK] = [status, { error: { code, message: 'Raw words.' } }]
    await look()
    await press('Keep it off')
    expect(said()).toContain(words)
    expect(said()).not.toContain('Raw')
    expect(close).not.toHaveBeenCalled()
  })

  it('goes on to the next one', async () => {
    const other = { ...rm('mv-2', 'move files.'), name: 'mv' }
    other.previous = { ...other.previous!, digest: 'mv' }
    inventory.tools.push(other)
    await look()
    await press('Keep it off')
    await look()
    expect(text()).toContain('move files.')
    expect(said()).toBe('')
    expect(close).not.toHaveBeenCalled()
  })
})

describe('signing in', () => {
  it('says why a page that is not secure cannot be opened', async () => {
    await draw(
      <SignIn
        connector={connector}
        connection={{
          ...connection,
          state: 'pending',
          next: { action: 'authorize', url: 'http://sentry.example/in' },
        }}
        opened={false}
        onOpen={() => {}}
        onClose={() => {}}
      />,
    )
    expect(said()).toContain('isn’t a secure one')
    expect(button('Open the page')).toBeUndefined()
  })
})
