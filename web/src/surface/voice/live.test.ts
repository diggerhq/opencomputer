// Where a call or dictation connects: the server's token through the host's API fetch, else the person's key.
import { afterEach, describe, expect, it, vi } from 'vitest'

const store = new Map<string, string>()
vi.stubGlobal('localStorage', {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => store.set(k, v),
  removeItem: (k: string) => store.delete(k),
})

afterEach(() => {
  store.clear()
  vi.resetModules()
})

const load = () => import('./live')
const answer = (status: number, body: unknown) => () => Promise.resolve(Response.json(body, { status }))

describe('liveUrl', () => {
  it("asks the host's API for a token and connects with it", async () => {
    const { liveUrl } = await load()
    const api = vi.fn(answer(200, { token: 'auth_tokens/x', expiresAt: 1 }))
    expect((await liveUrl(api, 'call'))?.url).toMatch(/v1alpha\.GenerativeService\.BidiGenerateContentConstrained\?access_token=auth_tokens%2Fx$/)
    expect(api).toHaveBeenCalledWith('/work/voice/token', expect.objectContaining({ method: 'POST', body: '{"use":"call"}' }))
  })

  it("uses the person's key when the server has none, and stops asking the server", async () => {
    const { liveUrl, setVoiceKey, asksForKey } = await load()
    setVoiceKey('mine')
    const api = vi.fn(answer(409, { error: { code: 'feature_unavailable' } }))
    expect((await liveUrl(api, 'dictation'))?.url).toMatch(/\?key=mine$/)
    expect((await liveUrl(api, 'dictation'))?.url).toMatch(/\?key=mine$/)
    expect(api).toHaveBeenCalledTimes(1)
    expect(asksForKey()).toBe(false)
  })

  it('answers null with neither, so the key form shows', async () => {
    const { liveUrl, asksForKey } = await load()
    expect(await liveUrl(answer(409, {}), 'call')).toBeNull()
    expect(asksForKey()).toBe(true)
  })

  it('tries the server again after a failure that may pass', async () => {
    const { liveUrl } = await load()
    const api = vi.fn(answer(502, {}))
    await liveUrl(api, 'call')
    await liveUrl(api, 'call')
    expect(api).toHaveBeenCalledTimes(2)
  })

  it('tells the server once when the session ends, with its id', async () => {
    const { liveUrl } = await load()
    const api = vi.fn(answer(200, { token: 't', id: 'vs_1', expiresAt: 1, limited: false }))
    const live = await liveUrl(api, 'call')
    live!.done()
    live!.done()
    expect(api).toHaveBeenCalledTimes(2)
    expect(api).toHaveBeenLastCalledWith('/work/voice/end', expect.objectContaining({ body: '{"id":"vs_1"}' }))
  })

  it("says when today's minutes are used up", async () => {
    const { liveUrl, VoiceRefused, closedWhy } = await load()
    const refused = liveUrl(answer(429, { error: { message: 'Used up.' } }), 'call')
    await expect(refused).rejects.toBeInstanceOf(VoiceRefused)
    await expect(liveUrl(answer(429, { error: { message: 'Used up.' } }), 'call')).rejects.toThrow('Used up.')
    const live = await liveUrl(answer(200, { token: 't', id: 'vs_1', expiresAt: Date.now(), limited: true }), 'call')
    expect(closedWhy(live, '', 1000)).toMatch(/today's voice minutes/)
    expect(closedWhy(null, '', 1000)).toBeUndefined()
  })
})
