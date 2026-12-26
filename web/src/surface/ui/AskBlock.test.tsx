// @vitest-environment happy-dom
// An ask's controls: an approval that can be remembered or is a plan, a
// question answered in words, a secret typed and sent once, a connection granted.

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Ask } from '@opencomputer/sdk/computer'
import { SurfaceContext } from '../hooks'
import type { Surface } from '../store/surface-store'
import { ApprovalBrief } from './ApprovalDetail'
import { ApprovalActs, AskBlock } from './AskBlock'

const ask = (over: Partial<Ask>): Ask => ({
  id: 'ask_1',
  sessionId: 'cs_1',
  turnId: 't_1',
  kind: 'approval',
  status: 'open',
  createdAt: '2026-11-26T00:00:00Z',
  closedAt: null,
  closedBy: null,
  answer: null,
  approval: null,
  question: null,
  secret: null,
  ...over,
})

let root: Root
let el: HTMLDivElement
let surface: {
  answer: ReturnType<typeof vi.fn>
  dismissAsk: ReturnType<typeof vi.fn>
  setSecret: ReturnType<typeof vi.fn>
  connectionOptions: ReturnType<typeof vi.fn>
  grantConnection: ReturnType<typeof vi.fn>
  host: { platform: string }
}

beforeEach(() => {
  el = document.createElement('div')
  document.body.append(el)
  root = createRoot(el)
  surface = {
    answer: vi.fn(),
    dismissAsk: vi.fn(),
    setSecret: vi.fn(),
    connectionOptions: vi.fn(),
    grantConnection: vi.fn(),
    host: { platform: 'web' },
  }
})
afterEach(() => {
  act(() => root.unmount())
  el.remove()
})

function draw(a: Ask, as: 'block' | 'step' = 'block') {
  act(() =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <SurfaceContext.Provider value={surface as unknown as Surface}>
          {as === 'step' ? (
            <>
              <ApprovalBrief ask={a} />
              <ApprovalActs ask={a} />
            </>
          ) : (
            <AskBlock ask={a} />
          )}
        </SurfaceContext.Provider>
      </QueryClientProvider>,
    ),
  )
}

const button = (label: string) => {
  const b = [...el.querySelectorAll('button')].find(
    (x) => x.textContent === label,
  )
  if (!b) throw new Error(`no button ${label}`)
  return b
}

// React tracks an input's value itself; set it the way a person typing does.
function type(input: HTMLInputElement, value: string) {
  const desc = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    'value',
  )!
  act(() => {
    // eslint-disable-next-line @typescript-eslint/unbound-method -- called on `input` here
    Reflect.apply(desc.set!, input, [value])
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

describe('approval', () => {
  it('offers to always allow what the call can remember', () => {
    draw(
      ask({
        approval: { toolName: 'Bash', command: 'ls', alwaysAllows: 'ls' },
      }),
      'step',
    )
    const always = button('Always allow')
    expect(always.title).toBe('Allows ls without asking again in this thread')
    act(() => always.click())
    expect(surface.answer).toHaveBeenCalledWith('cs_1', 'ask_1', {
      decision: 'always',
    })
  })

  it('shows a plan and approves it accepting edits', () => {
    draw(
      ask({
        approval: {
          toolName: 'ExitPlanMode',
          input: { plan: 'Step one' },
          alwaysAllows: 'acceptEdits',
        },
      }),
      'step',
    )
    expect(el.textContent).toContain('Step one')
    expect(el.textContent).not.toContain('Always allow')
    act(() => button('Approve, accept edits').click())
    expect(surface.answer).toHaveBeenCalledWith('cs_1', 'ask_1', {
      decision: 'always',
    })
  })

  it('approves a plan one way when the thread does not ask', () => {
    draw(
      ask({
        approval: {
          toolName: 'ExitPlanMode',
          input: { plan: 'p' },
          alwaysAllows: null,
        },
      }),
      'step',
    )
    expect(el.textContent).not.toContain('edits')
    act(() => button('Approve').click())
    expect(surface.answer).toHaveBeenCalledWith('cs_1', 'ask_1', {
      decision: 'allow',
    })
  })

  it('folds a long command to one line until asked', () => {
    const command =
      'cd /repo && \\\n  psql "$DATABASE_URL" -c "select 1"\necho done'
    draw(
      ask({
        approval: {
          toolName: 'Bash',
          input: { command, description: 'Check the database' },
        },
      }),
      'step',
    )
    expect(el.textContent).toContain('Check the database')
    expect(el.querySelector('pre')).toBeNull()
    expect(el.textContent).toContain('echo done')
    act(() => el.querySelector<HTMLElement>('[aria-expanded=false]')!.click())
    expect(el.querySelector('pre')?.textContent).toBe(command)
  })

  it('stays one line in the conversation, pointing to the box', () => {
    draw(
      ask({
        approval: {
          toolName: 'Bash',
          input: { command: 'git push', description: 'Push the branch' },
        },
      }),
    )
    expect(el.textContent).toContain('Push the branch')
    expect(el.textContent).toContain('Waiting on your OK, above the box')
    expect(
      [...el.querySelectorAll('button')].map((b) => b.textContent),
    ).toEqual(['Details'])
  })

  it('says a plan approved with edits was so', () => {
    draw(
      ask({
        status: 'answered',
        answer: { decision: 'always' },
        approval: { toolName: 'ExitPlanMode', input: { plan: 'p' } },
      }),
    )
    expect(el.textContent).toContain('Allowed, accepting edits')
  })
})

describe('question', () => {
  it('takes a typed answer', () => {
    draw(
      ask({
        kind: 'question',
        question: {
          questions: [{ id: 'q1', text: 'Which?', options: [{ label: 'A' }] }],
        },
      }),
    )
    // One click answers a single choice, so Send waits for words.
    expect(el.textContent).not.toContain('Send')
    type(el.querySelector('input')!, 'Neither, use C')
    act(() => button('Send').click())
    expect(surface.answer).toHaveBeenCalledWith('cs_1', 'ask_1', {
      answers: [{ questionId: 'q1', choices: [], text: 'Neither, use C' }],
    })
  })
})

describe('secret', () => {
  const secret = ask({
    kind: 'secret',
    secret: { name: 'API_TOKEN', purpose: 'To call the API', file: false },
  })

  it('sends the value once and clears it', async () => {
    let done!: () => void
    surface.setSecret.mockReturnValue(new Promise<void>((r) => (done = r)))
    draw(secret)
    expect(el.textContent).toContain('To call the API')
    const input = el.querySelector('input')!
    expect(input.type).toBe('password')
    type(input, 's3cret')
    await act(() => Promise.resolve(button('Save secret and continue').click()))
    expect(surface.setSecret).toHaveBeenCalledWith('cs_1', 'API_TOKEN', {
      value: 's3cret',
      file: false,
    })
    await vi.waitFor(() => expect(el.textContent).toContain('Saving…'))
    await act(() => Promise.resolve(done()))
    await vi.waitFor(() => expect(el.querySelector('input')).toBeNull())
    expect(el.innerHTML).not.toContain('s3cret')
    expect(el.textContent).toContain('Saved')
  })

  it('says when it could not be saved', async () => {
    surface.setSecret.mockRejectedValue(new Error('no'))
    draw(secret)
    type(el.querySelector('input')!, 'v')
    await act(() => Promise.resolve(button('Save secret and continue').click()))
    await vi.waitFor(() =>
      expect(el.textContent).toContain(
        'Could not save the secret. Please retry.',
      ),
    )
  })
})

describe('connection', () => {
  const connection = ask({
    kind: 'connection',
    connection: { service: 'gmail', reason: 'To read your inbox' },
  })
  const options = (over: object = {}) => ({
    service: 'gmail',
    name: 'Gmail',
    scopes: ['session', 'user'],
    connections: [
      { id: 'conn_1', label: 'me@work.com' },
      { id: 'conn_2', label: 'me@home.com' },
    ],
    ...over,
  })

  it('grants the picked connection to all my threads', async () => {
    surface.connectionOptions.mockResolvedValue(options())
    surface.grantConnection.mockResolvedValue(undefined)
    draw(connection)
    await vi.waitFor(() => expect(el.textContent).toContain('me@home.com'))
    expect(el.textContent).toContain('This needs a Gmail connection.')
    expect(el.textContent).toContain('To read your inbox')
    expect(surface.connectionOptions).toHaveBeenCalledWith('cs_1', 'gmail')
    const radio = (value: string) =>
      el.querySelector<HTMLInputElement>(`input[value="${value}"]`)!
    expect(radio('conn_1').checked).toBe(true)
    act(() => radio('conn_2').click())
    act(() => radio('user').click())
    await act(() => Promise.resolve(button('Grant and continue').click()))
    expect(surface.grantConnection).toHaveBeenCalledWith(
      'cs_1',
      { id: 'gmail', name: 'Gmail' },
      { connectionId: 'conn_2', scope: 'user' },
    )
    await vi.waitFor(() => expect(el.textContent).toContain('Granted'))
  })

  it('offers only this thread when not the owner', async () => {
    surface.connectionOptions.mockResolvedValue(
      options({ scopes: ['session'] }),
    )
    draw(connection)
    await vi.waitFor(() => expect(el.textContent).toContain('me@work.com'))
    expect(el.textContent).not.toContain('All my threads')
  })

  it('with nothing to grant, links to connect one', async () => {
    surface.connectionOptions.mockResolvedValue(options({ connections: [] }))
    draw(connection)
    await vi.waitFor(() => expect(el.textContent).toContain('Connect Gmail'))
    const link = el.querySelector('a')!
    expect(link.getAttribute('href')).toBe('/managed-agents/connections')
    expect(link.target).toBe('_blank')
    expect(el.textContent).not.toContain('Grant and continue')
  })

  it('says when the grant failed', async () => {
    surface.connectionOptions.mockResolvedValue(options())
    surface.grantConnection.mockRejectedValue(new Error('no'))
    draw(connection)
    await vi.waitFor(() => expect(el.textContent).toContain('me@work.com'))
    await act(() => Promise.resolve(button('Grant and continue').click()))
    await vi.waitFor(() =>
      expect(el.textContent).toContain('Could not grant the connection.'),
    )
  })

  it('says a closed one was granted', () => {
    draw({ ...connection, status: 'answered' })
    expect(el.textContent).toContain('Granted')
    expect(surface.connectionOptions).not.toHaveBeenCalled()
  })
})
