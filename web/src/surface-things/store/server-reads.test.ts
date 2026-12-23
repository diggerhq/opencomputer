import { describe, expect, it } from 'vitest'
import { serverReads } from './server-reads'

function reads(
  fetch: (path: string, init?: RequestInit) => Promise<Response>,
  toast: (t: { text: string; tone?: 'error' }) => void = () => {},
) {
  return serverReads({
    client: {} as never,
    fetch,
    store: {
      getState: () => ({ status: 'online', canAttach: true, earlierNext: {} }),
      setState: () => {},
    } as never,
    addUnder: () => {},
    toast,
  })
}

describe('a sent file', () => {
  it('asks for the result file and returns its bytes', async () => {
    let path = ''
    const file = reads((p) => {
      path = p
      return Promise.resolve(
        new Response('<h1>Bean There</h1>', {
          status: 200,
          headers: { 'content-type': 'text/plain' },
        }),
      )
    })
    const blob = await file.file('res_0123456789abcdef')
    expect(path).toBe('/work/results/res_0123456789abcdef/file')
    expect(await blob.text()).toBe('<h1>Bean There</h1>')
  })

  it('keeps the status and the server’s reason when the read fails', async () => {
    const file = reads(() =>
      Promise.resolve(
        Response.json(
          { error: { message: 'The file is no longer in the workspace.' } },
          { status: 404 },
        ),
      ),
    )
    await expect(file.file('res_1')).rejects.toMatchObject({
      status: 404,
      message: 'The file is no longer in the workspace.',
    })
  })
})

describe('stopping a device', () => {
  it('posts the stop of the result, and says why when it fails', async () => {
    const seen: [string, string | undefined][] = []
    const ok = reads((p, init) => {
      seen.push([p, init?.method])
      return Promise.resolve(Response.json({ id: 'ios_1', stopped: true }))
    })
    expect(await ok.stopDevice('res_0123456789abcdef')).toBe(true)
    expect(seen).toEqual([['/work/results/res_0123456789abcdef/stop', 'POST']])
    const toasts: string[] = []
    const refused = reads(
      () =>
        Promise.resolve(
          Response.json(
            { error: { message: 'Devices are not enabled on this server.' } },
            { status: 409 },
          ),
        ),
      (t) => toasts.push(t.text),
    )
    expect(await refused.stopDevice('res_1')).toBe(false)
    expect(toasts).toEqual([
      'Could not stop the device: Devices are not enabled on this server',
    ])
  })
})

describe('the folds of the list', () => {
  it('Earlier reads the aged threads and Done the done ones, each from its own cursor', async () => {
    const paths: string[] = []
    const state: Record<string, unknown> = { status: 'online', earlierNext: undefined, doneNext: 'p_9' }
    const held: unknown[] = []
    const r = serverReads({
      client: {
        read: (path: string) => {
          paths.push(path)
          return Promise.resolve({ rows: [{ kind: 'session', id: path }], next: path.includes('done=1') ? null : 'p_2' })
        },
      } as never,
      fetch: () => Promise.reject(new Error('unused')),
      store: { getState: () => state, setState: (c: object) => Object.assign(state, c) } as never,
      addUnder: (rows) => held.push(...rows),
      toast: () => {},
    })
    await r.loadEarlier()
    await r.loadDone()
    expect(paths).toEqual(['/work/threads?earlier=1&done=0&limit=50', '/work/threads?earlier=1&done=1&limit=50&before=p_9'])
    expect(state).toMatchObject({ earlierNext: 'p_2', doneNext: null })
    expect(held).toHaveLength(2)
    // Nothing more under Done: no read.
    await r.loadDone()
    expect(paths).toHaveLength(2)
  })
})
