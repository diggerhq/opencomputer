import { expect, test, type Page } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { extname, join } from 'node:path'
import { APP_BUILD } from '../playwright.config'
import { compiled } from '../scripts/from-device'
import { CONFIRMED, RELEASES } from '../src/from-device/names'
import { SETTLE_MS } from '../src/from-device/page'
import recording from '../src/surface/demo-data.json' with { type: 'json' }
import { demoLog, readLog } from '../src/surface/demo-log'

// The app opened from the device (work 178, src/from-device), and above all
// that no release can stay there against the server's will. The server here
// ships the built app, then changes what it ships.

test.use({ serviceWorkers: 'allow' })

const SID = 'cs_0pmnvt9w0pba00an'
const PATH = `/computer/work/t/${SID}`
const ROW = '[data-conversation] [data-index]'
const TYPES: Record<string, string> = {
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.woff2': 'font/woff2',
  '.svg': 'image/svg+xml',
}

const feed = recording.replies['/feed']
const log = demoLog(SID, 'long', feed.subject)
const ME = { id: 'user_e2e', email: 'e2e@example.com', orgId: feed.org, computerEnabled: true }

const GARBLED = 'const RELEASE = {'

interface Release {
  html: string
  // What `/sw.js` is answered with; null, as a server that has none: the page.
  worker: string | null
}
let built: Release
let live: Release
let server: Server
let app: string
let pages = 0
// How often what cannot be held was asked for: the missing file, or the worker that does not parse.
let refused = 0
let signedIn = true

// The same release under another name, its HTML and worker changed together, as a build does.
function release(name: string, edit: (html: string) => string = (h) => h, files: string[] = []): Release {
  const [first, ...code] = built.worker!.split('\n')
  const r = JSON.parse(first.slice('const RELEASE = '.length, -1)) as { html: string; files: string[] }
  const named = (html: string) => edit(html).replace('<title>', `<meta name="release" content="${name}"><title>`)
  return {
    html: named(built.html),
    worker: [`const RELEASE = ${JSON.stringify({ id: name, html: named(r.html), files: [...r.files, ...files] })};`, ...code].join('\n'),
  }
}
const broken = (html: string) => html.replace(/<script type="module"[^>]*src="[^"]*"[^>]*>/, '<script type="module">throw new Error("broken")')

test.beforeEach(async ({ context }) => {
  built = { html: readFileSync(join(APP_BUILD, 'index.html'), 'utf8'), worker: readFileSync(join(APP_BUILD, 'sw.js'), 'utf8') }
  live = release('one')
  pages = 0
  signedIn = true
  server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://localhost')
    const json = (body: unknown, status = 200) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
    const api = url.pathname.replace('/api/managed-agents/computer', '')
    if (url.pathname.startsWith('/api/') && !signedIn) return json({ error: 'signed out' }, 401)
    if (api === '/api/dashboard/me') return json(ME)
    if (api === '/feed' && url.pathname !== '/feed') {
      const after = url.searchParams.get('after')
      return json(after === null ? feed : { ...feed, from: after, to: after, rows: [], gone: [] })
    }
    if (api === `/sessions/${SID}/events`) return json(readLog(log, url.searchParams))
    if (api === `/work/reads/${SID}`) return json({})
    if (url.pathname.startsWith('/api/')) return json({ error: { code: 'not_found', message: 'Not recorded.' } }, 404)
    if (url.pathname === '/assets/gone.js' || (url.pathname === '/sw.js' && live.worker === GARBLED)) refused++
    if (url.pathname === '/sw.js' && live.worker !== null)
      return res.writeHead(200, { 'content-type': 'text/javascript' }).end(live.worker)
    if (url.pathname.startsWith('/assets/') && url.pathname !== '/assets/gone.js') {
      res.writeHead(200, { 'content-type': TYPES[extname(url.pathname)] ?? 'application/octet-stream', 'cache-control': 'public, max-age=31536000, immutable' })
      return res.end(readFileSync(join(APP_BUILD, url.pathname)))
    }
    if (req.headers['sec-fetch-dest'] === 'document') pages++
    res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'public, max-age=0, must-revalidate' }).end(live.html)
  })
  await new Promise<void>((done) => server.listen(0, done))
  app = `http://localhost:${(server.address() as AddressInfo).port}`
  await context.addCookies([{ name: 'oc_who', value: `${ME.orgId}.${ME.id}`, url: app }])
})
test.afterEach(async () => {
  server.closeAllConnections()
  await new Promise((done) => server.close(done))
})

const from = (page: Page) => page.evaluate(() => document.documentElement.dataset.from ?? 'network')
const name = (page: Page) => page.locator('meta[name="release"]').getAttribute('content')
const works = (page: Page) => expect(page.locator(ROW).last()).toContainText('(1000)')
const held = (page: Page) => page.evaluate(async (releases) => (await caches.keys()).filter((n) => n.startsWith(releases)).map((n) => n.slice(releases.length)), RELEASES)
// Another open, not a reload: a second reload in a row is asked of the server.
const open = async (page: Page, path = PATH) => {
  await page.goto('about:blank')
  await page.goto(app + path)
}

// The first visit, until the release is held and its worker answers.
async function hold(page: Page, id = 'one') {
  await page.goto(app + PATH)
  await works(page)
  expect(await from(page)).toBe('network')
  await expect.poll(() => ready(page, id), { timeout: 20_000 }).toBe(true)
}
const ready = (page: Page, id: string) =>
  page.evaluate(async ([name, confirmed]) => {
    const r = await navigator.serviceWorker.getRegistration()
    const cache = (await caches.has(name)) && (await caches.open(name))
    return !!cache && !!(await cache.match(confirmed)) && r?.active?.state === 'activated' && !r.installing && !r.waiting
  }, [RELEASES + id, CONFIRMED])

const settled = (page: Page) =>
  page.evaluate(async () => {
    const r = await navigator.serviceWorker.getRegistration()
    return !r!.installing && !r!.waiting
  })

test('opens from the device, with the server asked for no page and no code', async ({ page }) => {
  await hold(page)
  const before = pages
  await open(page)
  await works(page)
  expect(await from(page)).toBe('device')
  expect(pages).toBe(before)
  // Other pages are the server's.
  await open(page, '/billing')
  expect(await from(page)).toBe('network')
  await open(page, '/')
  expect(await from(page)).toBe('device')
  await open(page, '/?utm_source=x')
  expect(await from(page)).toBe('network')
})

test('a new release is fetched behind the open one, and is the next to open', async ({ page }) => {
  await hold(page)
  live = release('two')
  await open(page)
  expect(await name(page)).toBe('one')
  await works(page)
  await expect.poll(() => ready(page, 'two')).toBe(true)
  await open(page)
  await works(page)
  expect([await from(page), await name(page)]).toEqual(['device', 'two'])
  live = release('three')
  await open(page)
  await expect.poll(() => ready(page, 'three')).toBe(true)
  // The one before stays, for tabs still open on it.
  expect((await held(page)).sort()).toEqual(['three', 'two'])
})

test('a page that never stops asking the API keeps neither a new release nor a reload waiting', async ({ page }) => {
  await hold(page)
  live = release('two')
  await open(page)
  await page.evaluate(() => {
    const ask = (): unknown => fetch('/api/none').then(ask, () => {})
    for (let i = 0; i < 4; i++) ask()
  })
  await expect.poll(() => ready(page, 'two')).toBe(true)
  await page.reload()
  await works(page)
  expect([await from(page), await name(page)]).toEqual(['device', 'two'])
})

test('a release that does not start: the next open is the server’s, and the fix replaces it', async ({ page }) => {
  await hold(page)
  live = release('bad', broken)
  await open(page)
  await expect.poll(() => ready(page, 'bad')).toBe(true)

  await open(page)
  expect([await from(page), await name(page)]).toEqual(['device', 'bad'])
  await open(page)
  expect(await from(page)).toBe('network')
  await open(page)
  expect(await from(page)).toBe('device')
  // Twice is enough: from here on, only the server.
  for (let i = 0; i < 3; i++) {
    await open(page)
    expect(await from(page)).toBe('network')
  }

  live = release('fixed')
  await open(page)
  expect(await name(page)).toBe('fixed')
  await works(page)
  await expect.poll(() => ready(page, 'fixed')).toBe(true)
  await open(page)
  await works(page)
  expect([await from(page), await name(page)]).toEqual(['device', 'fixed'])
})

test('a broken release is replaced even when nobody opens it twice: its worker needs no app', async ({ page }) => {
  await hold(page)
  live = release('bad', broken)
  await open(page)
  await expect.poll(() => ready(page, 'bad')).toBe(true)
  live = release('fixed')
  await open(page)
  expect([await from(page), await name(page)]).toEqual(['device', 'bad'])
  await expect.poll(() => ready(page, 'fixed')).toBe(true)
  await open(page)
  await works(page)
  expect([await from(page), await name(page)]).toEqual(['device', 'fixed'])
})

test('a release with a missing file, or a worker that does not parse, is never opened from the device', async ({ page }) => {
  await hold(page)
  for (const next of [release('partial', undefined, ['/assets/gone.js']), { ...release('garbled'), worker: GARBLED }]) {
    live = next
    refused = 0
    await open(page)
    await works(page)
    // Asked for by the browser, and dropped.
    await expect.poll(() => refused).toBeGreaterThan(0)
    await expect.poll(() => settled(page)).toBe(true)
    expect(await held(page)).toEqual(['one'])
    expect([await from(page), await name(page)]).toEqual(['device', 'one'])
  }
  live = release('two')
  await open(page)
  await expect.poll(() => ready(page, 'two')).toBe(true)
})

const registrations = (page: Page) => page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length)
const caught = (page: Page) => page.evaluate(async () => (await caches.keys()).length)

test('the off switch removes all that was held, and can be turned on again', async ({ page }) => {
  await hold(page)
  live = { html: live.html, worker: await compiled('worker-off') }
  await open(page)
  expect(await from(page)).toBe('device')
  await works(page)
  // It takes over a few seconds after the page has loaded (worker-off.ts).
  await expect.poll(() => caught(page), { timeout: 20_000 }).toBe(0)
  // The page opened from the device registers `/sw.js` once it has started (page.ts).
  await page.waitForTimeout(SETTLE_MS + 1000)
  await open(page)
  expect(await from(page)).toBe('network')
  await works(page)
  expect(await caught(page)).toBe(0)

  live = release('two')
  await open(page)
  await works(page)
  await expect.poll(() => ready(page, 'two'), { timeout: 20_000 }).toBe(true)
  await open(page)
  await works(page)
  expect([await from(page), await name(page)]).toEqual(['device', 'two'])
})

// Storage that neither answers nor fails, in the worker alone.
const stuck = (code: string) => {
  const never = '() => new Promise(() => {})'
  return `for (const name of ['match', 'open', 'has', 'keys', 'delete']) CacheStorage.prototype[name] = ${never};\n${code}`
}

test('storage that never answers: the server’s page and files, and the off switch still takes over', async ({ page }) => {
  // It works while the release is held, and hangs once the worker is told to.
  live = release('one')
  live.worker += `\nself.addEventListener('message', () => { ${stuck('')} })`
  await hold(page)
  await page.evaluate(() => navigator.serviceWorker.getRegistration().then((r) => r!.active!.postMessage('hang')))
  await open(page)
  expect(await from(page)).toBe('network')
  await works(page)

  live = { html: live.html, worker: stuck(await compiled('worker-off')) }
  await open(page)
  await works(page)
  await expect
    .poll(() => page.evaluate(async () => {
      const r = await navigator.serviceWorker.getRegistration()
      return !r!.installing && !r!.waiting && r!.active!.state
    }), { timeout: 20_000 })
    .toBe('activated')
  await open(page)
  expect(await from(page)).toBe('network')
  await works(page)
})

test('a server that has no worker ends it too, as after a rollback', async ({ page }) => {
  await hold(page)
  live = { html: live.html, worker: null }
  await open(page)
  await expect.poll(async () => [await registrations(page), await caught(page)]).toEqual([0, 0])
  await open(page)
  expect(await from(page)).toBe('network')
})

test('a copy not confirmed for three days is not opened', async ({ page }) => {
  await hold(page)
  await page.evaluate(async ([name, confirmed]) => {
    const cache = await caches.open(name)
    await cache.put(confirmed, new Response(String(Date.now() - 3 * 86_400_000 - 1000)))
  }, [RELEASES + 'one', CONFIRMED])
  await open(page)
  expect(await from(page)).toBe('network')
  await works(page)
  // The server still ships it, so it is good again.
  await expect.poll(() => page.evaluate(async (confirmed) => Date.now() - Number(await (await caches.match(confirmed))!.text()) < 60_000, CONFIRMED)).toBe(true)
  await open(page)
  expect(await from(page)).toBe('device')
})

test('a second reload in a row is the server’s page', async ({ page }) => {
  await hold(page)
  await page.reload()
  expect(await from(page)).toBe('device')
  await works(page)
  await page.reload()
  expect(await from(page)).toBe('network')
})

test('nobody else’s threads: the page is drawn for the cookie’s person alone', async ({ page, context }) => {
  await hold(page)
  // What is kept is written a second after it is read.
  await page.waitForTimeout(2000)
  signedIn = false
  // Another person signed in: the edge names them with their session.
  await context.addCookies([{ name: 'oc_who', value: `${ME.orgId}.someone_else`, url: app }])
  await page.addInitScript((row) => {
    const seen = window as unknown as { rows178?: boolean }
    const tick = () => {
      seen.rows178 ||= !!document.querySelector(`${row}, [data-nav^="thread:"]`)
      requestAnimationFrame(tick)
    }
    tick()
  }, ROW)
  // Answered with nothing, so that the page stays to be looked at.
  await page.route('**/auth/login**', (route) => route.fulfill({ status: 204 }))
  await page.goto('about:blank')
  await page.goto(app + PATH)
  expect(await from(page)).toBe('device')
  // Long enough for a row to have been drawn, had one been going to be.
  await page.waitForTimeout(1500)
  expect(await page.evaluate(() => (window as unknown as { rows178?: boolean }).rows178)).toBe(false)
})
