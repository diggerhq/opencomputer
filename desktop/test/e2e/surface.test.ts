// The surface's desktop bundle (web's `npm run build:desktop`) in the shell,
// against the managed-agents Worker run locally behind the fake edge: it loads
// on oc://app/, reads through the proxy and the relayed socket, and shows a
// track the member made.
// Skipped when the bundle has not been built into ui/.
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron as electron, type ElectronApplication, type Page } from 'playwright-core'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { startStack, type Caller, type Stack } from '../../../services/managed-agents/test/fixtures/stack'
import { EDGE_MEMBER, startFakeEdge, type FakeEdge } from '../fake-edge'
import { publish, UI_KEY } from '../ui-publisher'

const root = join(__dirname, '../..')
const built = existsSync(join(root, 'ui/index.html'))

let stack: Stack
let me: Caller
let edge: FakeEdge
let app: ElectronApplication
let page: Page
let userData: string
const errors: string[] = []

beforeAll(async () => {
  if (!built) return
  stack = await startStack()
  me = await stack.member(EDGE_MEMBER.org, EDGE_MEMBER.name)
  await track(1, 'Billing page')
  edge = await startFakeEdge({ surface: me })
  userData = mkdtempSync(join(tmpdir(), 'oc-desktop-'))
  app = await electron.launch({
    args: [...(process.platform === 'linux' ? ['--no-sandbox'] : []), `--user-data-dir=${userData}`, root],
    env: { ...process.env, OC_EDGE_URL: edge.url, OC_PLAIN_KEY_STORE: '1', OC_UI_KEY: UI_KEY },
  })
  await app.evaluate(({ shell }) => {
    shell.openExternal = async (url: string) => {
      if (url.includes('/auth/app/authorize')) await fetch(url)
    }
  })
  page = await app.firstWindow()
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()))
  page.on('pageerror', (e) => errors.push(String(e)))
  await page.waitForURL('oc://app/__shell/signin.html')
  await page.evaluate(() => document.getElementById('go')!.click())
  await page.waitForURL('oc://app/')
})
async function track(n: number, name: string): Promise<void> {
  const made = await me.fetch('/work/tracks', {
    method: 'POST',
    headers: { 'idempotency-key': `idem_surfacetrack000${n}` },
    body: JSON.stringify({ tid: `trk_000000000000000${n}`, agentSessionId: `cs_000000000000000${n}`, name }),
  })
  if (made.status >= 300) throw new Error(`track.create: ${made.status} ${await made.text()}`)
}

afterAll(async () => {
  await app?.close()
  await edge?.close()
  await stack?.close()
  if (userData) rmSync(userData, { recursive: true, force: true })
})

test.skipIf(!built)('the surface loads in the shell and shows the rows the edge has', async () => {
  await page.locator('.surface[data-platform="desktop"]').waitFor()
  await page.getByText('Billing page').first().waitFor()
  expect(edge.seen).toContain('UPGRADE /api/managed-agents/computer/live')
  expect(edge.seen.some((s) => s.startsWith('GET /api/managed-agents/computer/'))).toBe(true)
  // For a person to look at; some CI displays cannot capture.
  await page.screenshot({ path: join(root, 'test-results/surface.png') }).catch(() => {})
  expect(errors).toEqual([])
})

// The page reconnects on its own clock, within 5 s of the socket closing
// (section 38.3, step 6). Here the socket stays down for longer than that, so
// the page says hello while the shell has no socket to send it on.
test.skipIf(!built)('a page that reconnects before the shell does still hears what happens next', { timeout: 90_000 }, async () => {
  edge.down = true
  for (const ws of edge.sockets.splice(0)) ws.close()
  await new Promise((r) => setTimeout(r, 6_000))
  edge.down = false
  await expect.poll(() => edge.sockets.length, { timeout: 60_000 }).toBe(1)
  await track(2, 'Invoices export')
  await page.getByText('Invoices export').first().waitFor()
})

// Work 186: the surface says it is up, so a newer build of it is kept.
test.skipIf(!built)('a newer surface from the edge replaces the one built in', async () => {
  const { version, files } = JSON.parse(readFileSync(join(root, 'ui/manifest.json'), 'utf8')) as { version: number; files: Record<string, string> }
  const newer = Object.fromEntries(Object.keys(files).map((path) => [path, readFileSync(join(root, 'ui', path))]))
  newer['index.html'] = Buffer.from(newer['index.html']!.toString().replace('<body>', '<body data-newer>'))
  edge.ui = publish(version + 1, newer)
  // Hidden, as when the app takes one by itself: Chromium slows such a page.
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.hide())
  await app.evaluate(({ Menu }) => {
    const view = Menu.getApplicationMenu()!.items.find((i) => i.label === 'View')!
    view.submenu!.items.find((i) => i.label === 'Reload')!.click()
  })
  await expect.poll(() => JSON.parse(readFileSync(join(userData, 'ui/state.json'), 'utf8')).current, { timeout: 15_000 }).toBe(`v${version + 1}`)
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.show())
  await page.locator('body[data-newer]').waitFor({ state: 'attached' })
  await page.getByText('Billing page').first().waitFor()
  // Only what changed was fetched.
  expect(edge.seen.filter((s) => s.startsWith('GET /desktop/ui/files/'))).toHaveLength(1)
})

// Last: it ends the session. The surface's own button signs out, and the
// window lands on the sign-in page and stays there, not on a blank app.
test.skipIf(!built)('sign out from the surface goes to the sign-in page', async () => {
  await page.getByRole('button', { name: 'Sign out' }).click()
  await page.waitForURL('oc://app/__shell/signin.html')
  await page.locator('#go').waitFor()
  await new Promise((r) => setTimeout(r, 1_000))
  expect(page.url()).toBe('oc://app/__shell/signin.html')
  expect(await page.locator('#go').isVisible()).toBe(true)
})
