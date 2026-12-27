import { describe, expect, it } from 'vitest'
import { desktopHost, type Bridge } from './host-desktop'
import { NOWHERE } from './host'

function bridge(api: number) {
  const sent: Record<string, unknown>[] = []
  let listener: Parameters<Bridge['on']>[0] = () => {}
  const oc: Bridge = {
    send: (m) => void sent.push(m),
    on: (cb) => void (listener = cb),
    host: {
      platform: 'desktop',
      api,
      principal: { org: 'org_a', subject: 'usr_1' },
      web: 'https://app.test',
    },
  }
  return { oc, sent, push: (m: Parameters<typeof listener>[0]) => listener(m) }
}

describe('the desktop host: orgs and settings (shell API 3)', () => {
  it('is not offered by an older shell', () => {
    expect(desktopHost(bridge(2).oc).account).toBeUndefined()
  })

  it('reads the orgs, says why a switch failed, and opens settings on the app org', async () => {
    const { oc, sent, push } = bridge(3)
    const account = desktopHost(oc).account!
    const orgs = account.orgs()
    const read = sent[sent.length - 1] as { t: string; id: string }
    expect(read.t).toBe('orgs.read')
    const list = [{ id: 'org_a', name: 'A', personal: true, current: true }]
    push({ t: 'orgs', id: read.id, orgs: list })
    expect(await orgs).toEqual(list)

    const switched = account.switchOrg('org_b')
    expect(sent[sent.length - 1]).toEqual({ t: 'org.switch', org: 'org_b' })
    push({
      t: 'org.error',
      message: 'You are not a member of that organization',
    })
    await expect(switched).rejects.toThrow('not a member')

    expect(account.web('/settings')).toBe('https://app.test/settings?org=org_a')
  })
})

describe('the desktop host: links', () => {
  it("gives a thread's web address, which opens outside the app", () => {
    const host = desktopHost(bridge(3).oc)
    expect(host.link?.({ ...NOWHERE, thread: 'cs_1', at: 7 })).toBe('https://app.test/computer/work/t/cs_1?at=7')
  })

  it('gives none when the shell does not say where the web app is', () => {
    const { oc } = bridge(3)
    expect(desktopHost({ ...oc, host: { ...oc.host, web: undefined } }).link?.(NOWHERE)).toBeUndefined()
  })
})
