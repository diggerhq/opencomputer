// The app's own update (work 186), in the shell: electron-updater replaced by
// a stand-in that quits where the real one would install, over the placeholder
// page: what the page is told, and the restart it asks for.
import { mkdtempSync, rmSync } from 'node:fs'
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
  await app.evaluate(({ shell }) => {
    shell.openExternal = async (url: string) => {
      if (url.includes('/auth/app/authorize')) await fetch(url)
    }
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
  await downloaded('9.0.0')
  await page.evaluate(() => {
    ;(window as any).told = []
    ;(window as any).oc.on((m: any) => m.t === 'update' && (window as any).told.push(m.update.version))
  })
  await downloaded('9.1.0')
  await expect.poll(() => page.evaluate(() => (window as any).told)).toEqual(['9.1.0'])
  await page.reload()
  await page.evaluate(() => {
    ;(window as any).told = []
    ;(window as any).oc.on((m: any) => m.t === 'update' && (window as any).told.push(m.update.version))
  })
  await downloaded('9.2.0')
  await expect.poll(() => page.evaluate(() => (window as any).told.at(-1))).toBe('9.2.0')
})

test('out of sight, it still waits; the button restarts it', async () => {
  let gone = false
  const closed = new Promise<void>((r) => app.once('close', () => ((gone = true), r())))
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.hide())
  await new Promise((r) => setTimeout(r, 1500))
  expect(gone).toBe(false)
  await page.evaluate(() => (window as any).oc.send({ t: 'update.install' }))
  await closed

  await launch()
  await expect.poll(win).toMatchObject({ visible: true })
})
