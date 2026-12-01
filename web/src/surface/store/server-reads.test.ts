import { describe, expect, it } from 'vitest'
import { serverReads } from './server-reads'

function reads(fetch: (path: string, init?: RequestInit) => Promise<Response>) {
  return serverReads({
    client: {} as never,
    fetch,
    store: {
      getState: () => ({ status: 'online', canAttach: true, earlierNext: {} }),
      setState: () => {},
    } as never,
    addUnder: () => {},
    toast: () => {},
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
