import { expect, test, type Page, type Route } from '@playwright/test'
import type { PageLoad } from '../src/lib/page-load'
import recording from '../src/surface/demo-data.json' with { type: 'json' }
import { demoLog, readLog } from '../src/surface/demo-log'

// A person who comes back sees their list and the open thread from the device,
// before any answer (work 178). The build is the one that ships, without the
// demo host, since that one skips `/me`, the principal and the first feed. The
// API is answered here for the first visit, and never for the second: a page
// that waits for it stays on its loading bars.

const APP = 'http://localhost:5199'
const SID = 'cs_0pmnvt9w0pba00an'
const ROW = '[data-conversation] [data-index]'

const feed = recording.replies['/feed']
const log = demoLog(SID, 'long', feed.subject)
const ME = { id: 'user_e2e', email: 'e2e@example.com', orgId: feed.org, computerEnabled: true }

function answer(route: Route) {
  const url = new URL(route.request().url())
  const path = url.pathname.replace('/api/managed-agents/computer', '')
  const after = url.searchParams.get('after')
  if (path === '/api/dashboard/me') return route.fulfill({ json: ME })
  if (path === '/feed')
    return route.fulfill({ json: after === null ? feed : { ...feed, from: after, to: after, rows: [], gone: [] } })
  if (path === `/sessions/${SID}/events`) return route.fulfill({ json: readLog(log, url.searchParams) })
  return route.fulfill({ status: 404, json: { error: { code: 'not_found', message: 'Not recorded.' } } })
}

declare global {
  interface Window {
    // On each frame, whether the page's loading bars could be seen.
    bars178: boolean[]
  }
}

async function watchBars(page: Page) {
  await page.addInitScript(() => {
    window.bars178 = []
    const tick = () => {
      const bar = document.querySelector('[data-slot="work-skeleton"] .oc-shimmer')
      window.bars178.push(!!bar && Number(getComputedStyle(bar).opacity) > 0)
      requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  })
}

test('a warm open draws the list and the thread with the API silent, and shows no loading bars', async ({ page, context }) => {
  let silent = false
  let unanswered = 0
  await context.addCookies([{ name: 'oc_who', value: `${ME.orgId}.${ME.id}`, url: APP }])
  await page.route(
    (url) => url.origin !== APP,
    (route) => route.abort(),
  )
  await page.route(`${APP}/{api,auth}/**`, (route) => {
    if (silent) return void unanswered++
    return answer(route)
  })
  await page.routeWebSocket(/\/live$/, () => {})
  await watchBars(page)

  // Each load as the page sent it (lib/page-load.ts), which leaving the page brings on.
  const loads: PageLoad[] = []
  page.on('request', (r) => {
    if (!r.url().endsWith('/telemetry')) return
    const fact = r.postDataJSON() as { name: string; data: PageLoad }
    if (fact.name === 'app.load') loads.push(fact.data)
  })
  const leave = () =>
    page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true })
      document.dispatchEvent(new Event('visibilitychange'))
    })

  await page.goto(`${APP}/computer/work/t/${SID}`)
  await expect(page.locator(ROW).last()).toContainText('(1000)')
  // What is kept is written a second after it is read.
  await page.waitForTimeout(2000)

  await leave()
  await expect.poll(() => loads.length).toBe(1)

  silent = true
  await page.reload()
  await expect(page.locator(ROW).last()).toContainText('(1000)')
  await expect(page.locator(`[data-nav="thread:${SID}"]`).first()).toBeVisible()
  expect(unanswered).toBeGreaterThan(0)
  expect(await page.evaluate(() => window.bars178.includes(true))).toBe(false)

  await leave()
  await expect.poll(() => loads.length).toBe(2)
  const [first, warm] = loads
  const at = (l: PageLoad, mark: string, on?: string) => l.marks.find((m) => m.mark === mark && m.on === on)?.at ?? NaN
  for (const l of loads) {
    expect(l.session_id).toBe(SID)
    expect(at(l, 'started')).toBeGreaterThanOrEqual(at(l, 'navigated', l === first ? 'open' : 'reload'))
    expect(at(l, 'painted', 'thread')).toBeGreaterThanOrEqual(at(l, 'painted', 'shell'))
    expect(at(l, 'hidden')).toBeGreaterThan(at(l, 'painted', 'thread'))
  }
  // The first visit painted what the server answered; the warm open had no answer, and waited behind no `/me` and no list.
  expect(at(first, 'painted', 'list')).toBeGreaterThanOrEqual(at(first, 'answered', 'feed'))
  expect(at(first, 'painted', 'thread')).toBeGreaterThanOrEqual(at(first, 'answered', 'events'))
  expect(at(first, 'waited', 'me')).toBeGreaterThanOrEqual(at(first, 'waiting', 'me'))
  expect(warm.marks.filter((m) => m.mark === 'answered' && m.on !== 'script')).toEqual([])
  expect(warm.marks.filter((m) => m.on === 'me' || (m.mark === 'waiting' && m.on === 'list'))).toEqual([])
})
