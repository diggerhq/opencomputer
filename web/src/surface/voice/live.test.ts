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
    expect(await liveUrl(api, 'call')).toMatch(/v1alpha\.GenerativeService\.BidiGenerateContentConstrained\?access_token=auth_tokens%2Fx$/)
    expect(api).toHaveBeenCalledWith('/work/voice/token', expect.objectContaining({ method: 'POST', body: '{"use":"call"}' }))
  })

  it("uses the person's key when the server has none, and stops asking the server", async () => {
    const { liveUrl, setVoiceKey, asksForKey } = await load()
    setVoiceKey('mine')
    const api = vi.fn(answer(409, { error: { code: 'feature_unavailable' } }))
    expect(await liveUrl(api, 'dictation')).toMatch(/\?key=mine$/)
    expect(await liveUrl(api, 'dictation')).toMatch(/\?key=mine$/)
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
})
