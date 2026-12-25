import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { appUpdate, missed } from '../../src/main/releases'
import { channelOf, INSTALL_WINDOW_MS, landsMidInstall, menuLabel, newer, UPDATE_TIMES, Updates, type UpdateHooks, type UpdateState } from '../../src/main/updates'

class FakeUpdater extends EventEmitter {
  checks = 0
  installs: boolean[][] = []
  async checkForUpdates() {
    this.checks++
  }
  quitAndInstall(...how: boolean[]) {
    this.installs.push(how)
  }
}

function setup(unsupported?: string) {
  const updater = new FakeUpdater()
  const told: { title: string; restart?: boolean }[] = []
  const states: UpdateState['kind'][] = []
  const remembered: (string | null)[] = []
  const hooks: UpdateHooks = {
    changed: (s) => states.push(s.kind),
    tell: (m) => told.push({ title: m.title, restart: m.restart }),
    remember: (v) => remembered.push(v),
  }
  return { updater, told, states, remembered, updates: new Updates(updater, '0.2.0', hooks, unsupported) }
}

describe('the update channel follows the version', () => {
  test.each([
    ['0.2.0', 'latest'],
    ['0.2.0-beta.1', 'beta'],
    ['1.0.0-alpha', 'alpha'],
  ])('%s', (v, c) => expect(channelOf(v)).toBe(c))
})

describe('updates', () => {
  test('a background check that finds an update downloads it without a message box', () => {
    const { updater, told, updates } = setup()
    updates.check()
    updater.emit('checking-for-update')
    updater.emit('update-available', { version: '0.3.0' })
    expect(menuLabel(updates.state)).toEqual({ label: 'Downloading Update…', enabled: false })
    updater.emit('update-downloaded', { version: '0.3.0' })
    expect(told).toEqual([])
    expect(menuLabel(updates.state)).toEqual({ label: 'Restart to Update to 0.3.0', enabled: true })
    updates.restart()
    updates.restart()
    // Silent, and running again after.
    expect(updater.installs).toEqual([[true, true]])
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

  test('"Check for Updates…" says it is downloading, once', () => {
    const { updater, told, updates } = setup()
    updates.check(true)
    updater.emit('update-available', { version: '0.3.0' })
    updates.check(true)
    updater.emit('update-downloaded', { version: '0.3.0' })
    expect(told.map((t) => t.title)).toEqual(['Downloading OpenComputer 0.3.0', 'Downloading OpenComputer 0.3.0'])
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

describe('an install that did not happen', () => {
  test('a downloaded update is kept for the next launch', () => {
    const { updater, remembered, updates } = setup()
    updates.check()
    updater.emit('update-downloaded', { version: '0.3.0' })
    expect(remembered).toEqual(['0.3.0'])
  })

  test('a launch still on an older version says so once the update is back, with the restart', () => {
    const { updater, told, updates } = setup()
    updates.lastPending('0.3.0')
    updates.check()
    expect(told).toEqual([])
    updater.emit('update-downloaded', { version: '0.3.0' })
    updater.emit('update-downloaded', { version: '0.3.0' })
    expect(told).toEqual([{ title: 'OpenComputer 0.3.0 didn’t install', restart: true }])
  })

  test('a launch on the new version forgets it, and says nothing', () => {
    const { updater, told, remembered, updates } = setup()
    updates.lastPending('0.2.0')
    updates.check()
    updater.emit('update-downloaded', { version: '0.3.0' })
    expect(remembered).toEqual([null, '0.3.0'])
    expect(told).toEqual([])
  })

  test('a restart notes when it began, for a launch during the install', () => {
    const restarts: string[] = []
    const updater = new FakeUpdater()
    const updates = new Updates(updater, '0.2.0', { changed: () => {}, tell: () => {}, restarting: (v) => restarts.push(v) })
    updater.emit('update-downloaded', { version: '0.3.0' })
    updates.restart()
    expect(restarts).toEqual(['0.3.0'])
  })

  test('a launch moments after the restart, still old, with ShipIt at work, steps aside', () => {
    const at = 1_000_000
    const yes = () => true
    expect(landsMidInstall({ version: '0.3.0', restartAt: at }, '0.2.0', at + 3_000, yes)).toBe(true)
    // ShipIt done or gone, too late, already new, or no restart.
    expect(landsMidInstall({ version: '0.3.0', restartAt: at }, '0.2.0', at + 3_000, () => false)).toBe(false)
    expect(landsMidInstall({ version: '0.3.0', restartAt: at }, '0.2.0', at + INSTALL_WINDOW_MS + 1, yes)).toBe(false)
    expect(landsMidInstall({ version: '0.3.0', restartAt: at }, '0.3.0', at + 3_000, yes)).toBe(false)
    expect(landsMidInstall({ version: '0.3.0' }, '0.2.0', at, yes)).toBe(false)
    expect(landsMidInstall(null, '0.2.0', at, yes)).toBe(false)
  })

  test('versions compare by number, a release after its prereleases', () => {
    expect(newer('0.10.0', '0.9.1')).toBe(true)
    expect(newer('0.5.0', '0.4.1')).toBe(true)
    expect(newer('0.4.1', '0.4.1')).toBe(false)
    expect(newer('0.3.0', '0.3.0-beta.2')).toBe(true)
    expect(newer('0.3.0-beta.10', '0.3.0-beta.2')).toBe(true)
    expect(newer('0.3.0-beta.1', '0.3.0')).toBe(false)
  })
})

describe('with nobody doing anything', () => {
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())
  test('it looks again every hour, and after a sleep at once', () => {
    const { updater, updates } = setup()
    updates.start()
    updater.emit('update-not-available')
    vi.advanceTimersByTime(UPDATE_TIMES.check - 1)
    expect(updater.checks).toBe(1)
    vi.advanceTimersByTime(UPDATE_TIMES.tick)
    expect(updater.checks).toBe(2)
    updater.emit('error', new Error('offline'))
    vi.setSystemTime(Date.now() + 8 * 60 * 60_000)
    vi.advanceTimersByTime(UPDATE_TIMES.tick)
    expect(updater.checks).toBe(3)
  })

  test('a downloaded update waits for the person, however long, and is not looked for again', () => {
    const { updater, updates } = setup()
    updates.start()
    updater.emit('update-downloaded', { version: '0.3.0' })
    vi.advanceTimersByTime(48 * 60 * 60_000)
    expect(updater.installs).toEqual([])
    expect(updater.checks).toBe(1)
  })

  test('an install that fails can be tried again', () => {
    const { updater, updates } = setup()
    updates.start()
    updater.emit('update-downloaded', { version: '0.3.0' })
    updates.restart()
    updater.emit('error', new Error('no space'))
    updater.emit('update-downloaded', { version: '0.3.0' })
    updates.restart()
    expect(updater.installs).toHaveLength(2)
  })
})

describe('how far behind', () => {
  const list = ['0.2.0', '0.3.0-beta.1', '0.3.0', '0.4.0'].map((version, i) => ({ version, date: `2026-12-0${i + 1}` }))
  const names = (v: string) => missed(list, v)?.map((r) => r.version)

  test('counts what its channel would get, and nothing when it cannot know', () => {
    expect(names('0.2.0')).toEqual(['0.3.0', '0.4.0'])
    expect(names('0.3.0-beta.1')).toEqual(['0.3.0', '0.4.0'])
    expect(names('0.4.0')).toEqual([])
    expect(names('0.1.0')).toBeUndefined()
    expect(missed('<html>', '0.2.0')).toBeNull()
  })

  test('the page hears of a downloaded update, or of a newer one where the app cannot take it', () => {
    const behind = missed(list, '0.2.0')
    expect(appUpdate(null, behind, false)).toBeNull()
    expect(appUpdate('0.3.0', behind, false)).toEqual({ version: '0.3.0', by: 'restart', behind: 2 })
    expect(appUpdate('0.3.0', null, false)).toEqual({ version: '0.3.0', by: 'restart', behind: null })
    expect(appUpdate(null, behind, true)).toEqual({ version: '0.4.0', by: 'download', behind: 2 })
    expect(appUpdate(null, [], true)).toBeNull()
  })
})
