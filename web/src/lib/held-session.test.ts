import { beforeEach, describe, expect, it, vi } from 'vitest'

const me = (id = 'u1', orgId = 'o1') => ({ id, orgId, email: `${id}@b.c` })
const store = new Map<string, string>()
let cookie = ''

// A page load: the module is made again, the device keeps what it held.
async function load(who: string) {
  cookie = who
  vi.resetModules()
  return import('./held-session')
}

beforeEach(() => {
  store.clear()
  vi.stubGlobal('document', {
    get cookie() {
      return cookie
    },
  })
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  })
})

describe('held session', () => {
  it('gives a returning person back what was learnt', async () => {
    const a = await load('')
    expect(a.heldSession()).toBeNull()
    a.holdMe(me())
    a.holdAbout(me(), { principal: { org: 'o1', subject: 'usr_1' } })
    a.holdMe(me())

    const b = await load('x=1; oc_who=o1.u1')
    expect(b.heldSession()?.me.email).toBe('u1@b.c')
    expect(b.heldAbout(me())?.principal?.subject).toBe('usr_1')
  })

  it('gives nothing to another person, another organization or no session', async () => {
    const a = await load('')
    a.holdMe(me())
    for (const who of ['oc_who=o1.u2', 'oc_who=o2.u1', 'oc_who=', '']) {
      expect((await load(who)).heldSession()).toBeNull()
    }
  })

  it('drops what it knew when `/me` names somebody else', async () => {
    const a = await load('')
    a.holdMe(me())
    a.holdAbout(me(), {
      principal: { org: 'o1', subject: 'usr_1' },
      used: true,
    })
    a.holdMe(me('u1', 'o2'))
    expect(a.heldAbout(me())).toBeNull()
    expect(a.heldSession()).toEqual({ me: me('u1', 'o2') })
    // Late news about the one before is not kept as this one's.
    a.holdAbout(me(), { used: true })
    expect(a.heldSession()?.used).toBeUndefined()
  })

  it('holds nothing after sign-out', async () => {
    const a = await load('oc_who=o1.u1')
    a.holdMe(me())
    a.forgetSession()
    expect(a.heldSession()).toBeNull()
    expect((await load('oc_who=o1.u1')).heldSession()).toBeNull()
  })

  it('ignores a record it cannot read', async () => {
    store.set('oc:held-session', '{"me":{"id":1}}')
    expect((await load('oc_who=o1.u1')).heldSession()).toBeNull()
  })
})
