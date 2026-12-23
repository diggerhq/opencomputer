import { EventEmitter } from 'node:events'
import { describe, expect, test } from 'vitest'
import { channelOf, menuLabel, Updates, type UpdateHooks, type UpdateState } from '../../src/main/updates'

class FakeUpdater extends EventEmitter {
  checks = 0
  installs = 0
  async checkForUpdates() {
    this.checks++
  }
  quitAndInstall() {
    this.installs++
  }
}

function setup(unsupported?: string) {
  const updater = new FakeUpdater()
  const told: { title: string; restart?: boolean }[] = []
  const ready: string[] = []
  const states: UpdateState['kind'][] = []
  const hooks: UpdateHooks = { changed: (s) => states.push(s.kind), notifyReady: (v) => ready.push(v), tell: (m) => told.push({ title: m.title, restart: m.restart }) }
  return { updater, told, ready, states, updates: new Updates(updater, '0.2.0', hooks, unsupported) }
}

describe('the update channel follows the version', () => {
  test.each([
    ['0.2.0', 'latest'],
    ['0.2.0-beta.1', 'beta'],
    ['1.0.0-alpha', 'alpha'],
  ])('%s', (v, c) => expect(channelOf(v)).toBe(c))
})

describe('updates', () => {
  test('a background check that finds an update downloads it and notifies once, without a message box', () => {
    const { updater, told, ready, updates } = setup()
    updates.check()
    updater.emit('checking-for-update')
    updater.emit('update-available', { version: '0.3.0' })
    expect(menuLabel(updates.state)).toEqual({ label: 'Downloading Update…', enabled: false })
    updater.emit('update-downloaded', { version: '0.3.0' })
    updater.emit('update-downloaded', { version: '0.3.0' })
    expect(ready).toEqual(['0.3.0'])
    expect(told).toEqual([])
    expect(menuLabel(updates.state)).toEqual({ label: 'Restart to Update to 0.3.0', enabled: true })
    updates.restart()
    expect(updater.installs).toBe(1)
  })

  test('a background check that fails or finds nothing stays quiet', () => {
    const { updater, told, updates } = setup()
    updates.check()
    updater.emit('error', new Error('offline'))
    updates.check()
    updater.emit('update-not-available')
    expect(told).toEqual([])
    expect(updater.checks).toBe(2)
  })

  test('"Check for Updates…" says up to date, or the error', () => {
    const { updater, told, updates } = setup()
    updates.check(true)
    updater.emit('update-not-available')
    updates.check(true)
    updater.emit('error', new Error('HttpError: 404\nmore'))
    expect(told.map((t) => t.title)).toEqual(['You’re up to date', 'Couldn’t check for updates'])
  })

  test('"Check for Updates…" says it is downloading, and the ready update notifies', () => {
    const { updater, told, ready, updates } = setup()
    updates.check(true)
    updater.emit('update-available', { version: '0.3.0' })
    updates.check(true)
    updater.emit('update-downloaded', { version: '0.3.0' })
    expect(told.map((t) => t.title)).toEqual(['Downloading OpenComputer 0.3.0', 'Downloading OpenComputer 0.3.0'])
    expect(ready).toEqual(['0.3.0'])
    expect(updater.checks).toBe(1)
  })

  test('"Check for Updates…" with an update ready offers the restart', () => {
    const { updater, told, updates } = setup()
    updates.check()
    updater.emit('update-downloaded', { version: '0.3.0' })
    updates.check(true)
    expect(told).toEqual([{ title: 'OpenComputer 0.3.0 is ready', restart: true }])
    expect(updater.checks).toBe(1)
  })

  test('a manual check during a background one is answered when it ends', () => {
    const { updater, told, updates } = setup()
    updates.check()
    updater.emit('checking-for-update')
    updates.check(true)
    updater.emit('update-not-available')
    expect(told.map((t) => t.title)).toEqual(['You’re up to date'])
    expect(updater.checks).toBe(1)
  })

  test('an install that does not update itself says so and never checks', () => {
    const { updater, told, updates } = setup('This install updates with your package manager.')
    updates.check()
    updates.check(true)
    expect(updater.checks).toBe(0)
    expect(told.map((t) => t.title)).toEqual(['Updates'])
    expect(menuLabel(updates.state).enabled).toBe(true)
  })
})
