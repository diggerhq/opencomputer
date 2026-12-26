// The UI kept current from the edge (work 186), in the shell: small signed
// bundles over the placeholder page. What decides is unit-tested; this is the
// window, the page and the disk.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron as electron, type ElectronApplication, type Page } from 'playwright-core'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { startFakeEdge, type FakeEdge } from '../fake-edge'
import { publish, UI_KEY } from '../ui-publisher'

let edge: FakeEdge
let app: ElectronApplication
let page: Page
let userData: string

const ui = (v: number, script = `window.oc.send({ t: 'ready' })`) =>
  publish(v, { 'index.html': `<!doctype html><body><p id="v">${v}</p><script src="/app.js"></script>`, 'app.js': script })
const state = () => JSON.parse(readFileSync(join(userData, 'ui/state.json'), 'utf8')) as { current: string | null; bad: number }
const shows = () => page.locator('#v').textContent({ timeout: 1000 }).catch(() => null)
const reload = () =>
  app.evaluate(({ Menu }) => {
    const view = Menu.getApplicationMenu()!.items.find((i) => i.label === 'View')!
    view.submenu!.items.find((i) => i.label === 'Reload')!.click()
  })
const launch = async () => {
  app = await electron.launch({
    args: [...(process.platform === 'linux' ? ['--no-sandbox'] : []), `--user-data-dir=${userData}`, join(__dirname, '../..')],
    env: { ...process.env, OC_EDGE_URL: edge.url, OC_PLAIN_KEY_STORE: '1', OC_UI: 'placeholder', OC_UI_KEY: UI_KEY, OC_UI_FAST: '1' },
  })
  await app.evaluate(({ shell }) => {
    shell.openExternal = async (url: string) => {
      if (url.includes('/auth/app/authorize')) await fetch(url)
    }
  })
  page = await app.firstWindow()
}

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
  await app?.close()
  await edge?.close()
  rmSync(userData, { recursive: true, force: true })
})

test('Reload takes a newer one', async () => {
  edge.ui = ui(5)
  await reload()
  await expect.poll(shows).toBe('5')
  await expect.poll(() => state().current).toBe('v5')
  expect(await page.evaluate(() => (window as any).oc.host.api)).toBe(2)
})

test('a hidden window takes it by itself', async () => {
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.hide())
  edge.ui = ui(6)
  await expect.poll(shows, { timeout: 10_000 }).toBe('6')
  await expect.poll(() => state().current).toBe('v6')
  // Reloading does not bring the window forward.
  expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.isVisible())).toBe(false)
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.show())
})

test('one whose page breaks is dropped for the one before', async () => {
  edge.ui = ui(7, 'throw new Error("broken")')
  await reload()
  await expect.poll(shows).toBe('7')
  await expect.poll(shows, { timeout: 10_000 }).toBe('6')
  expect(state()).toMatchObject({ bad: 7, current: 'v6' })
})

test('the next launch starts with the last that worked, offline', async () => {
  await app.close()
  edge.ui = new Map()
  await launch()
  // A cold start on a busy runner takes longer than poll's default second.
  await expect.poll(shows, { timeout: 10_000 }).toBe('6')
})
