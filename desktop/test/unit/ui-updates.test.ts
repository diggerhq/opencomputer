import { generateKeyPairSync } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { readState } from '../../src/main/bundle'
import { UI_TIMES, UiUpdates, type UiDeps } from '../../src/main/ui-updates'
import { SHELL_API } from '../../src/shared/bridge'
import { publish, sha, UI_KEY, type Published } from '../ui-publisher'

let edge: Published
let asked: string[]
let root: string
let builtin: string
let away: number
let reloads: number
let tooOld: number
let made: UiUpdates[]

const page = (v: number) => ({ 'index.html': `<html>${v}`, 'assets/same.js': 'same', 'assets/app.js': `app ${v}` })

function start(o: Partial<UiDeps> = {}): UiUpdates {
  const ui = new UiUpdates({
    root,
    builtin,
    base: 'https://edge.test/desktop/ui',
    keyPem: UI_KEY,
    shell: 1,
    fetch: (async (url: string) => {
      const path = url.slice('https://edge.test/desktop/ui/'.length)
      asked.push(path)
      const data = edge.get(path)
      // A file that is not there is answered with the dashboard's document.
      return new Response(new Uint8Array(data ?? Buffer.from('<!doctype html>')))
    }) as unknown as typeof fetch,
    reload: () => void reloads++,
    awayFor: () => away,
    shellTooOld: () => void tooOld++,
    ...o,
  })
  made.push(ui)
  return ui
}
const served = (ui: UiUpdates) => readFileSync(join(ui.dir, 'index.html'), 'utf8')

/** An app that has taken `v` and had its page come up. */
async function running(v: number): Promise<UiUpdates> {
  edge = publish(v, page(v))
  const ui = start()
  await ui.reloadNow()
  ui.loaded()
  ui.ready()
  reloads = 0
  asked = []
  return ui
}

beforeEach(() => {
  edge = new Map()
  asked = []
  made = []
  away = reloads = tooOld = 0
  root = mkdtempSync(join(tmpdir(), 'oc-ui-'))
  builtin = mkdtempSync(join(tmpdir(), 'oc-builtin-'))
  mkdirSync(join(builtin, 'assets'))
  for (const [path, text] of Object.entries(page(3))) writeFileSync(join(builtin, path), text)
  writeFileSync(join(builtin, 'manifest.json'), JSON.stringify({ version: 3, shell: 1, files: Object.fromEntries(Object.entries(page(3)).map(([p, t]) => [p, sha(t)])) }))
})
afterEach(() => {
  for (const ui of made) ui.stop()
  vi.useRealTimers()
})

describe('what is fetched', () => {
  test('not the same version, an older one, one signed by another key, or without a key', async () => {
    for (const p of [publish(3, page(3)), publish(2, page(2)), publish(5, page(5), { key: generateKeyPairSync('ed25519').privateKey })]) {
      edge = p
      await start().look()
      expect(readState(root).next).toBeNull()
    }
    edge = publish(5, page(5))
    await start({ keyPem: '' }).reloadNow()
    expect([readState(root).next, reloads]).toEqual([null, 1])
  })
  test('a deploy under way: nothing is taken, and the next look has it', async () => {
    const whole = publish(5, page(5))
    edge = new Map([...whole, ['manifest.sig', publish(4, page(4)).get('manifest.sig')!]])
    const ui = start()
    await ui.look()
    expect(readState(root).next).toBeNull()
    edge = new Map(whole)
    edge.delete(`files/${sha('app 5')}.txt`)
    await ui.look()
    expect(readState(root).next).toBeNull()
    edge = whole
    await ui.look()
    expect(readState(root).next).toBe('v5')
  })
})

describe('when it is taken', () => {
  test('a file changed on disk: the built-in, and it is fetched again', async () => {
    edge = publish(5, page(5))
    await start().look()
    writeFileSync(join(root, 'v5/assets/app.js'), 'something else')
    const ui = start()
    expect(ui.version).toBe(3)
    await ui.look()
    expect(start().version).toBe(5)
  })
})

describe('a bundle whose page never comes up', () => {
  test('is dropped for the one before, for good; its fix is taken', async () => {
    const ui = await running(5)
    edge = publish(6, page(6))
    await ui.reloadNow()
    vi.useFakeTimers()
    ui.loaded()
    await vi.advanceTimersByTimeAsync(UI_TIMES.trial)
    vi.useRealTimers()
    expect([ui.version, reloads, served(ui)]).toEqual([5, 2, '<html>5'])
    expect(existsSync(join(root, 'v6'))).toBe(false)
    ui.loaded()
    await ui.look()
    expect(readState(root)).toMatchObject({ bad: 6, next: null, last: 5 })
    edge = publish(7, page(7))
    await ui.reloadNow()
    expect(ui.version).toBe(7)
  })
})

test('web/ does not ask for more than the shells beside it have', () => {
  const read = (path: string) => readFileSync(join(__dirname, '../../..', path), 'utf8')
  const { needs, phone } = JSON.parse(read('web/desktop-shell.json')) as { needs: number; phone: number }
  expect(needs).toBeLessThanOrEqual(SHELL_API)
  expect(phone).toBeLessThanOrEqual(Number(/shell: (\d+)/.exec(read('mobile/capacitor.config.ts'))![1]))
})
