// The app's own update (work 186), in the shell: electron-updater replaced by
// a stand-in that quits where the real one would install, over the placeholder
// page. When to restart is unit-tested; this is the page, the quit, and how
// the app comes back.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron as electron, type ElectronApplication, type Page } from 'playwright-core'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { startFakeEdge, type FakeEdge } from '../fake-edge'

let edge: FakeEdge
let app: ElectronApplication
let page: Page
let userData: string

const launch = async () => {
  app = await electron.launch({
    args: [...(process.platform === 'linux' ? ['--no-sandbox'] : []), `--user-data-dir=${userData}`, join(__dirname, '../..')],
    env: { ...process.env, OC_EDGE_URL: edge.url, OC_PLAIN_KEY_STORE: '1', OC_UI: 'placeholder', OC_FAKE_UPDATER: '1' },
  })
  await app.evaluate(({ app, shell }) => {
    shell.openExternal = async (url: string) => {
      if (url.includes('/auth/app/authorize')) await fetch(url)
    }
    const u = (globalThis as any).ocUpdater
    u.checkForUpdates = async () => {}
    u.quitAndInstall = () => app.quit()
  })
  page = await app.firstWindow()
}
const downloaded = (version: string) => app.evaluate((_e, version) => void (globalThis as any).ocUpdater.emit('update-downloaded', { version }), version)
const win = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => ({ visible: w.isVisible(), minimized: w.isMinimized() }))[0])

beforeAll(async () => {
  edge = await startFakeEdge()
  userData = mkdtempSync(join(tmpdir(), 'oc-desktop-'))
  await launch()
  await page.waitForURL('oc://app/__shell/signin.html')
  await page.evaluate(() => document.getElementById('go')!.click())
  await page.waitForURL('oc://app/')
  await page.locator('#log').waitFor()
})
afterAll(async () => {
  await app?.close().catch(() => {})
  await edge?.close()
  rmSync(userData, { recursive: true, force: true })
})

test('the page is told of it, and again when it loads', async () => {
  // In use: focus is not to be had under every window manager.
  await page.evaluate(() => (window as any).oc.send({ t: 'busy', busy: true }))
  await downloaded('9.0.0')
  await page.evaluate(() => {
    ;(window as any).told = []
    ;(window as any).oc.on((m: any) => m.t === 'update' && (window as any).told.push(m.update.version))
  })
  await downloaded('9.1.0')
  await expect.poll(() => page.evaluate(() => (window as any).told)).toEqual(['9.1.0'])
  await page.reload()
  await page.evaluate(() => {
    ;(window as any).oc.send({ t: 'busy', busy: true })
    ;(window as any).told = []
    ;(window as any).oc.on((m: any) => m.t === 'update' && (window as any).told.push(m.update.version))
  })
  await downloaded('9.2.0')
  await expect.poll(() => page.evaluate(() => (window as any).told.at(-1))).toBe('9.2.0')
})

test('out of sight, it restarts by itself and comes back out of sight', async () => {
  const closed = new Promise<void>((r) => app.once('close', () => r()))
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.hide())
  // Held while the page has something to lose.
  await new Promise((r) => setTimeout(r, 1500))
  expect(await win()).toMatchObject({ visible: false })
  await page.evaluate(() => (window as any).oc.send({ t: 'busy', busy: false }))
  await closed
  expect(JSON.parse(readFileSync(join(userData, 'window-state.json'), 'utf8')).restarted).toMatchObject({ into: '9.2.0', window: 'hidden' })

  await launch()
  await page.waitForURL('oc://app/')
  await page.locator('#log').waitFor()
  await new Promise((r) => setTimeout(r, 1000))
  expect(await win()).toMatchObject({ visible: false })
})

test('the same version is not restarted into twice, but the button still does it', async () => {
  await downloaded('9.2.0')
  await new Promise((r) => setTimeout(r, 1500))
  expect(await win()).toMatchObject({ visible: false })
  const closed = new Promise<void>((r) => app.once('close', () => r()))
  await page.evaluate(() => (window as any).oc.send({ t: 'update.install' }))
  await closed
})

test('opened by hand after that, it shows its window', async () => {
  await launch()
  await expect.poll(win).toMatchObject({ visible: true })
})
