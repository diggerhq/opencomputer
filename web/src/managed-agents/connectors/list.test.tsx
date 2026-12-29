// @vitest-environment happy-dom
// The list of tools and accounts: what is opened in another window, and what a refusal says.

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AuthContext, type AuthContextValue } from '@/hooks/useAuth'
import { notifyError } from '@/lib/errors'
import { ToolsAndAccounts } from './ToolsAndAccounts'

vi.mock('@/lib/errors', () => ({
  notifyError: vi.fn(),
  notifySuccess: vi.fn(),
}))

const connector = {
  id: 'mcp_1',
  name: 'Sentry',
  url: 'https://mcp.sentry.dev/mcp',
  auth: 'oauth',
  addedBy: 'usr_dana',
}
/** An account at one of OpenComputer's own services. */
const linear = {
  id: 'con_lin',
  provider: 'linear',
  kind: 'tool',
  label: 'linear',
  displayName: 'Dana',
  status: 'connected',
  scopes: [],
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
}
const user = {
  id: 'usr_dana',
  email: 'dana@acme.example',
  orgs: [{ id: 'org_1', name: 'Acme', isActive: true, isPersonal: false }],
}

let root: Root
let client: QueryClient
/** Where the server says to sign in. */
let page: string
/** Where a connected account works, or null while that cannot be read; undefined when there is no account. */
let grants: { scope: string; subject: string; tools: null }[] | null | undefined
const open = vi.fn<() => Window | null>()

const answer = (status: number, body: unknown) =>
  Promise.resolve(
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    }),
  )
/** Until nothing is being read or sent, however slow the machine. */
const settle = () =>
  act(async () => {
    const pause = () => new Promise((done) => setTimeout(done, 10))
    do await pause()
    while (client.isFetching() || client.isMutating())
    await pause()
  })
const find = (role: string, text: string) => {
  const found = [
    ...document.querySelectorAll<HTMLElement>(
      role === 'button' ? 'button' : `[role=${role}]`,
    ),
  ].find((el) =>
    (el.getAttribute('aria-label') ?? el.textContent ?? '').includes(text),
  )
  if (!found) throw new Error(`no ${role} ${text}`)
  return found
}
/** In the open dialog: the list behind it has buttons with the same words. */
const pressHere = async (text: string) => {
  const button = [
    ...document.querySelectorAll<HTMLElement>('[role=dialog] button'),
  ].find((el) => el.textContent === text)
  if (!button) throw new Error(`no ${text} in the dialog`)
  act(() => button.click())
  await settle()
}
const press = async (role: string, text: string) => {
  await vi.waitFor(() => find(role, text))
  act(() => find(role, text).click())
  await settle()
}

/** Opens a row's menu. */
const more = async (name: string) => {
  act(() => {
    find('button', `More for ${name}`).dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    )
  })
  await settle()
}
const place = (text: string) => {
  const label = [...document.querySelectorAll('label')].find((l) =>
    l.textContent?.includes(text),
  )
  if (!label) throw new Error(`no place ${text}`)
  return document.getElementById(label.htmlFor)!
}

const draw = async (hasThreads: boolean) => {
  act(() =>
    root.render(
      <AuthContext.Provider value={{ user } as unknown as AuthContextValue}>
        <QueryClientProvider client={client}>
          <ToolsAndAccounts hasThreads={hasThreads} />
        </QueryClientProvider>
      </AuthContext.Provider>,
    ),
  )
  await settle()
}

beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  grants = undefined
  open.mockReset().mockReturnValue(null)
  vi.mocked(notifyError).mockReset()
  vi.stubGlobal('open', open)
  vi.stubGlobal(
    'fetch',
    vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : input.toString()
      const method = init?.method ?? 'GET'
      const connection = {
        id: 'con_1',
        connector: 'mcp_1',
        label: 'Sentry',
        account: null,
        owner: 'usr_dana',
        state: 'pending',
        tools: { total: 0, approved: 0, changed: 0 },
        next: { action: 'authorize', url: page },
      }
      if (grants !== undefined && url.endsWith('/managed-agents/connections'))
        return answer(200, { connections: [linear] })
      if (grants !== undefined && url.includes('/connections')) {
        const connected = { ...connection, state: 'connected', next: null }
        if (url.includes('/grants/')) {
          if (method === 'PUT')
            return answer(503, { error: { message: 'Try again shortly.' } })
          // Taken away, and then the platform stops answering what is left.
          grants = null
          return answer(200, { stillReachedBy: [] })
        }
        if (url.includes('/grants'))
          return grants
            ? answer(200, { grants, nextCursor: null })
            : answer(503, { error: { message: 'Unavailable.' } })
        if (url.includes('/tools'))
          return answer(200, {
            revision: 1,
            tools: [
              {
                name: 'read',
                digest: 'read',
                definition: { name: 'read' },
                state: 'approved',
                previous: null,
              },
            ],
          })
        if (url.includes('/con_1')) return answer(200, connected)
        if (url.includes('connector='))
          return answer(200, { connections: [connected], nextCursor: null })
      }
      if (method === 'DELETE')
        return answer(409, {
          error: { code: 'connector_in_use', message: 'there is 1' },
        })
      if (method === 'POST') return answer(201, connection)
      if (url.includes('/org/members'))
        return answer(200, [{ ...user, name: 'Dana', role: 'admin' }])
      if (url.includes('/connections/con_1')) return answer(200, connection)
      if (url.includes('/connectors'))
        return answer(200, { connectors: [connector], nextCursor: null })
      return answer(200, { connections: [], nextCursor: null })
    }),
  )
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const el = document.createElement('div')
  document.body.append(el)
  root = createRoot(el)
  await draw(false)
})
afterEach(() => {
  act(() => root.unmount())
  document.body.replaceChildren()
  vi.unstubAllGlobals()
})

it.each(['http://sentry.example/in', 'javascript:alert(1)'])(
  'opens no window for %s',
  async (url) => {
    page = url
    await press('button', 'Connect Sentry')
    await vi.waitFor(() => find('alert', 'isn’t a secure one'))
    expect(open).not.toHaveBeenCalled()
  },
)

it('says to allow pop-ups when the browser let none open', async () => {
  page = 'https://sentry.example/in'
  await press('button', 'Connect Sentry')
  expect(open).toHaveBeenCalledTimes(1)
  await press('button', 'Open the page')
  expect(open).toHaveBeenCalledTimes(2)
  expect(notifyError).toHaveBeenCalledWith(
    'Allow pop-ups for OpenComputer, then try again.',
  )
})

it('says why a connector somebody else uses cannot be removed', async () => {
  await more('Sentry')
  await press('menuitem', 'Remove from Acme')
  await press('button', 'Remove Sentry')
  await vi.waitFor(() => expect(notifyError).toHaveBeenCalled())
  const [title, error] = vi.mocked(notifyError).mock.calls[0]
  expect(title).toBe('That didn’t work.')
  expect((error as Error).message).toBe(
    'Someone else at Acme has an account at Sentry. It can go once they’ve removed theirs.',
  )
})

it('keeps what a save did on the screen when where it works cannot be read again', async () => {
  grants = [{ scope: 'user', subject: 'usr_dana', tools: null }]
  await act(() => client.invalidateQueries())
  await settle()
  await more('Sentry')
  await press('menuitem', 'Tools and where')
  act(() => place('All my threads').click())
  act(() => place('Everyone at Acme').click())
  await press('button', 'Save')
  find(
    'alert',
    'Saved: all your threads, off. Not saved: everyone at Acme, on.',
  )
  find('alert', 'Where it works can’t be read right now.')
  // Saving on top of places that could not be read would say, and do, the wrong thing.
  expect(() => find('button', 'Save')).toThrow()
  grants = []
  await pressHere('Try again')
  const line = find('alert', 'Saved: all your threads, off.').textContent
  expect(line).not.toContain('can’t be read')
  expect(place('All my threads').getAttribute('aria-checked')).toBe('false')
  find('button', 'Save')
})

it('says so in a built-in account when where it works cannot be read, and reads it again when asked', async () => {
  grants = [{ scope: 'user', subject: 'usr_dana', tools: null }]
  await draw(true)
  await act(() => client.invalidateQueries())
  await settle()
  await more('Linear')
  await press('menuitem', 'Where it works')
  grants = null
  await act(() => client.invalidateQueries())
  await settle()
  find('alert', 'Where it works can’t be read right now.')
  expect(place('All my threads').getAttribute('aria-checked')).toBe('true')
  expect(() => find('button', 'Save')).toThrow()
  grants = []
  await pressHere('Try again')
  expect(() => find('alert', 'can’t be read')).toThrow()
  expect(place('All my threads').getAttribute('aria-checked')).toBe('false')
  find('button', 'Save')
})
