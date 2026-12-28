import { describe, expect, test } from 'vitest'
import { Auth, type TokenReply } from '../../src/main/auth'
import type { Principal } from '../../src/shared/bridge'

const jwt = (org: string, user = 'user_01J0000000000000000000000A') =>
  `h.${Buffer.from(JSON.stringify({ org_id: org, user_id: user })).toString('base64url')}.s`

const reply = (org: string, n: number, user?: string): TokenReply => ({
  access_token: jwt(org, user),
  expires_in: 900,
  refresh_token: `ocr_${n}`,
  device_id: 'dev_1',
})

/** An Auth already signed in to `org_a` with refresh token ocr_0, and the edge `answer` plays. */
function signedIn(answer: (body: URLSearchParams, url: string) => Response) {
  const calls: URLSearchParams[] = []
  let disk: Buffer | null = Buffer.from(
    JSON.stringify({ refreshToken: 'ocr_0', deviceId: 'dev_1', principal: { org: 'org_a', subject: 'usr_01j0000000000000000000000a' } }),
  )
  const heard: (Principal | null)[] = []
  const auth = new Auth({
    edge: 'https://edge.test',
    deviceName: 'Mac',
    fetch: (async (url: string, init?: RequestInit) => {
      const body = new URLSearchParams(String(init?.body ?? ''))
      calls.push(body)
      return answer(body, url)
    }) as typeof fetch,
    openExternal: () => {},
    load: () => disk,
    save: (b) => (disk = b),
    seal: (s) => Buffer.from(s),
    unseal: (b) => b.toString(),
  })
  auth.onChange((p) => heard.push(p))
  return { auth, calls, heard, disk: () => disk }
}

describe('switching org', () => {
  test('swaps the tokens for the new org and tells the listeners', async () => {
    const { auth, calls, heard, disk } = signedIn((body) => {
      if (body.get('grant_type') === 'org_switch') return Response.json(reply(body.get('org_id')!, 1))
      return Response.json(reply('org_a', 9))
    })
    const p = await auth.switchOrg('org_b')
    expect(p.org).toBe('org_b')
    expect(calls[0]!.get('refresh_token')).toBe('ocr_0')
    expect(heard).toEqual([p])
    expect(JSON.parse(disk()!.toString())).toMatchObject({ refreshToken: 'ocr_1', principal: { org: 'org_b' } })
    expect(await auth.token()).toBe(jwt('org_b'))
  })

  test('says why when the edge refuses, and stays where it was', async () => {
    const { auth, heard } = signedIn(() => Response.json({ error: 'invalid_grant' }, { status: 403 }))
    await expect(auth.switchOrg('org_x')).rejects.toThrow('not a member')
    expect(auth.principal?.org).toBe('org_a')
    expect(heard).toEqual([])
  })

  test('a refresh that comes back in another org (a lost switch reply) moves the app there', async () => {
    const { auth, heard } = signedIn(() => Response.json(reply('org_b', 2)))
    expect(await auth.token()).toBe(jwt('org_b'))
    expect(auth.principal?.org).toBe('org_b')
    expect(heard.map((p) => p?.org)).toEqual(['org_b'])
  })

  test('a refresh that comes back as someone else signs out', async () => {
    const { auth, heard } = signedIn(() => Response.json(reply('org_a', 2, 'user_01J0000000000000000000000B')))
    expect(await auth.token()).toBeNull()
    expect(heard).toEqual([null])
  })
})
