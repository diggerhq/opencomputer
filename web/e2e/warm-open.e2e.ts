import { expect, test, type Page, type Route } from '@playwright/test'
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
  // Each load's `app.load` (lib/load-meter.ts), as the page sent it.
  const loads: Record<string, number>[] = []
  page.on('request', (r) => {
    if (!r.url().endsWith('/telemetry')) return
    const fact = r.postDataJSON() as { name: string; data: Record<string, number> }
    if (fact.name === 'app.load') loads.push(fact.data)
  })

  await page.goto(`${APP}/computer/work/t/${SID}`)
  await expect(page.locator(ROW).last()).toContainText('(1000)')
  // What is kept is written a second after it is read.
  await page.waitForTimeout(2000)

  silent = true
  await page.reload()
  await expect(page.locator(ROW).last()).toContainText('(1000)')
  await expect(page.locator(`[data-nav="thread:${SID}"]`).first()).toBeVisible()
  expect(unanswered).toBeGreaterThan(0)
  expect(await page.evaluate(() => window.bars178.includes(true))).toBe(false)
  // The first visit waited on `/me` and the server; the warm open on neither, and says so.
  await expect.poll(() => loads.length).toBe(2)
  const [first, warm] = loads
  console.log('app.load', JSON.stringify(loads))
  expect(first).toMatchObject({ session_id: SID, me_held: 0, list_held: 0, thread_held: 0, reload: 0 })
  expect(first.wait_me_ms).toBeGreaterThan(0)
  expect(warm).toMatchObject({ session_id: SID, me_held: 1, list_held: 1, thread_held: 1, reload: 1, wait_me_ms: 0, wait_list_ms: 0 })
  for (const l of loads) expect(l.shell_ms).toBeLessThanOrEqual(l.thread_ms)
})
