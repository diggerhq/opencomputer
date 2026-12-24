import { expect, test, type Page } from '@playwright/test'

// A thread opens at its end, and nobody sees it load (work 139). The demo
// host's long threads: `long` is 2,000 messages, `tools` ends in a turn of
// 2,000 tool events.

const SID = 'cs_0pmnvt9w0pba00an'
// The read that opens a thread: the 200 events before a seq past every log's end.
const OPENING = `?before=${Number.MAX_SAFE_INTEGER}&limit=200`
const ROW = '[data-conversation] [data-index]'

interface Frame {
  rows: number
  height: number
  // Distance from the end, in px.
  bottom: number
  filled: boolean
  // The last row's text and where it is.
  last: string
  lastTop: number
  reading: boolean
  // The reads the demo host had served by this frame.
  reads: number
}

declare global {
  interface Window {
    frames139: Frame[]
  }
}

// What the conversation shows, on every frame.
async function record(page: Page) {
  await page.addInitScript(() => {
    window.frames139 = []
    const tick = () => {
      const el = document.querySelector('[data-conversation]')
      const rows = [...document.querySelectorAll<HTMLElement>('[data-conversation] [data-index]')]
      const last = rows.sort((a, b) => Number(b.dataset.index) - Number(a.dataset.index))[0]
      window.frames139.push({
        rows: rows.length,
        height: el?.scrollHeight ?? 0,
        bottom: el ? Math.round(el.scrollHeight - el.scrollTop - el.clientHeight) : 0,
        filled: el ? el.scrollHeight > el.clientHeight : false,
        last: last?.textContent ?? '',
        lastTop: last ? Math.round(last.getBoundingClientRect().top) : 0,
        reading: !!document.querySelector('[data-reading]'),
        reads: performance.getEntriesByType('mark').filter((m) => m.name.startsWith('demo:read')).length,
      })
      requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  })
}

const frames = (page: Page) => page.evaluate(() => window.frames139.splice(0))

// The frames with content. A page that is not drawn records none, and then
// "every frame" would say nothing.
const drawnOf = (all: Frame[]) => {
  const drawn = all.filter((f) => f.rows > 0)
  expect(drawn.length, `${all.length} frames recorded`).toBeGreaterThanOrEqual(3)
  return drawn
}

// The reads the demo host served, as their query strings.
const reads = (page: Page) =>
  page.evaluate(() =>
    performance
      .getEntriesByType('mark')
      .filter((m) => m.name.startsWith('demo:read'))
      .map((m) => m.name.slice('demo:read'.length)),
  )

// WebKit in CI makes a few frames a second, and its first page can go a second
// without one: the page is opened once frames are being made, and watched
// until some with content are recorded, however long that takes.
const ticking = (page: Page) =>
  page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
const drawing = (page: Page) =>
  page.waitForFunction(() => window.frames139.filter((f) => f.rows > 0).length >= 3)

async function open(page: Page, fake: 'long' | 'tools' | 'running') {
  await record(page)
  await ticking(page)
  await page.goto(`/computer/work/t/${SID}?fake=${fake}`)
  await page.waitForSelector(ROW)
  await drawing(page)
  await page.waitForTimeout(1000)
  // The long log, not the recording's short one: over that every test here would pass.
  await expect(page.locator(ROW).last()).toContainText({ long: '(1000)', tools: '(21)', running: 'Running' }[fake])
}

test('a long thread opens by link in one read, drawn once, at its end', async ({ page }) => {
  await open(page, 'long')
  const drawn = drawnOf(await frames(page))
  expect(await reads(page)).toEqual([OPENING])
  // One drawing: from the first frame with content, the view is full, at
  // the end, and what it shows stays where it is.
  expect(new Set(drawn.map((f) => f.last)).size).toBe(1)
  for (const f of drawn) {
    expect(f.filled).toBe(true)
    expect(f.bottom).toBeLessThanOrEqual(1)
    expect(Math.abs(f.lastTop - drawn[0].lastTop)).toBeLessThanOrEqual(1)
  }
})

test('a thread ending in a very long turn opens at its end and stays there', async ({ page }) => {
  await open(page, 'tools')
  const drawn = drawnOf(await frames(page))
  // The first drawing waits for at most three pages before the window (the
  // fifth read is the one the drawn pane asks for); what lands later goes
  // above, and the end does not move.
  expect(drawn[0].reads).toBeLessThanOrEqual(5)
  expect(new Set(drawn.map((f) => f.last)).size).toBe(1)
  for (const f of drawn) {
    expect(f.bottom).toBeLessThanOrEqual(1)
    expect(Math.abs(f.lastTop - drawn[0].lastTop)).toBeLessThanOrEqual(1)
  }
})

// A running turn shows its last few steps: rows measured smaller than their
// estimate as the end is reached must not read as the reader scrolling up.
test('a thread with a long running turn opens at its end and keeps following it', async ({ page }) => {
  await open(page, 'running')
  const drawn = drawnOf(await frames(page))
  for (const f of drawn) expect(f.bottom).toBeLessThanOrEqual(1)
  await expect(page.getByRole('button', { name: 'Jump to latest' })).toHaveCount(0)
})

// What is new may be asked for; the window is not read again.
async function toppedUp(page: Page, windows: string[]) {
  const all = await reads(page)
  expect(all.filter((q) => !q.startsWith('?after='))).toEqual(windows)
}

test('a thread seen before opens from memory, with no loading state', async ({ page }) => {
  await open(page, 'long')
  await page.getByRole('button', { name: 'New' }).first().click()
  await expect(page.locator(ROW)).toHaveCount(0)
  // Longer than a pane left keeps its streams, so that opening it again always tops it up.
  await page.waitForTimeout(1200)
  await frames(page)
  await page.locator(`[data-nav="thread:${SID}"]`).first().click()
  await page.waitForSelector(ROW)
  await drawing(page)
  await page.waitForTimeout(500)
  const seen = await frames(page)
  expect(seen.some((f) => f.reading)).toBe(false)
  for (const f of drawnOf(seen)) expect(f.bottom).toBeLessThanOrEqual(1)
  await toppedUp(page, [OPENING])
})

test('scrolling up reads earlier pages without moving what is read', async ({ page }) => {
  await open(page, 'long')
  let pages = (await reads(page)).length
  let landed = 0
  for (let i = 0; landed < 3 && i < 4000; i++) {
    // Scrolled in steps, not by the wheel: WebKit animates a wheel scroll, and
    // the view must be still for a move to be the page's doing.
    await page.locator('[data-conversation]').evaluate((el) => (el.scrollTop -= 240))
    await page.waitForTimeout(16)
    if ((await reads(page)).length === pages) continue
    // A page was asked for: watch a row in the middle of the view while it
    // lands, and keep scrolling, since a page that lands on a scroll the pane
    // has not heard of yet must not undo it. The row moves by the scrolling
    // and by nothing else.
    const moved = await page.evaluate(async () => {
      const all = () => [...document.querySelectorAll<HTMLElement>('[data-conversation] [data-index]')]
      const el = document.querySelector('[data-conversation]')!
      const mid = el.getBoundingClientRect().top + el.clientHeight / 2
      const text = all().find((r) => r.getBoundingClientRect().bottom > mid)!.textContent
      const top = () => all().find((r) => r.textContent === text)?.getBoundingClientRect().top
      const from = top()!
      let max = 0
      let scrolled = 0
      const t0 = performance.now()
      while (performance.now() - t0 < 600) {
        await new Promise((r) => requestAnimationFrame(r))
        const now = top()
        if (now === undefined) return Infinity
        max = Math.max(max, Math.abs(now - from - scrolled))
        const was = el.scrollTop
        el.scrollTop = was - 4
        // Told at once, as a reader's scroll is before the frame is laid out.
        el.dispatchEvent(new Event('scroll'))
        scrolled += was - el.scrollTop
      }
      return max
    })
    expect(moved).toBeLessThanOrEqual(1)
    pages = (await reads(page)).length
    landed++
  }
  expect(landed).toBe(3)
  expect((await reads(page)).pop()).toMatch(/^\?before=e1.*&limit=500$/)
})

test('a thread the pointer rested on opens drawn, with nothing read on the way', async ({ page }) => {
  await record(page)
  await ticking(page)
  await page.goto('/computer/work?fake=long')
  const row = page.locator(`[data-nav="thread:${SID}"]`).first()
  await row.hover()
  await expect.poll(() => reads(page)).toContain(OPENING)
  await page.waitForTimeout(300)
  const before = await reads(page)
  await frames(page)
  await row.click()
  await page.waitForSelector(ROW)
  await drawing(page)
  await page.waitForTimeout(500)
  // From the first frame the pane is there, it shows the thread's end.
  const pane = (await frames(page)).filter((f) => f.height > 0)
  for (const f of pane) {
    expect(f.rows).toBeGreaterThan(0)
    expect(f.reading).toBe(false)
    expect(f.bottom).toBeLessThanOrEqual(1)
  }
  const windows = (all: string[]) => all.filter((q) => q.includes('before='))
  expect(windows(await reads(page))).toEqual(windows(before))
})

// The conversations kept on the device (work 178), by session.
const kept = (page: Page) =>
  page.evaluate(async () => {
    const found: string[] = []
    for (const { name } of await indexedDB.databases()) {
      if (!name?.startsWith('oc-things:')) continue
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open(name)
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => reject(req.error!)
      })
      const keys = await new Promise<IDBValidKey[]>((resolve, reject) => {
        const req = db.transaction('kv').objectStore('kv').getAllKeys()
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => reject(req.error!)
      })
      db.close()
      found.push(...keys.map(String).filter((k) => k.startsWith('ev/')))
    }
    return found
  })

test('a reload draws the open thread from the device, with no loading state', async ({ page }) => {
  await open(page, 'long')
  await expect.poll(() => kept(page)).toContain(`ev/${SID}`)
  await page.reload()
  await page.waitForSelector(ROW)
  await drawing(page)
  await page.waitForTimeout(500)
  const all = await frames(page)
  const drawn = drawnOf(all)
  // Nothing had to be read for the first drawing, and no later one moved it.
  await toppedUp(page, [])
  expect(all.some((f) => f.reading)).toBe(false)
  expect(new Set(drawn.map((f) => f.last)).size).toBe(1)
  for (const f of drawn) {
    expect(f.filled).toBe(true)
    expect(f.bottom).toBeLessThanOrEqual(1)
    expect(Math.abs(f.lastTop - drawn[0].lastTop)).toBeLessThanOrEqual(1)
  }
  // From the first frame the pane is there, it shows the thread.
  for (const f of all.filter((f) => f.height > 0)) expect(f.rows).toBeGreaterThan(0)
})

test('signing out removes the conversations kept on the device, in every tab', async ({ page, context }) => {
  await open(page, 'long')
  const other = await context.newPage()
  await open(other, 'long')
  await expect.poll(() => kept(other)).toContain(`ev/${SID}`)
  await page.getByRole('button', { name: 'Open account menu' }).first().click()
  await page.getByRole('menuitem', { name: /sign out|log out/i }).click()
  await page.waitForURL('**/auth/login')
  expect(await kept(other)).toEqual([])
  // The tab left open reads a thread and does not keep it.
  await other.getByRole('button', { name: 'New' }).first().click()
  await other.waitForTimeout(1200)
  await other.locator(`[data-nav="thread:${SID}"]`).first().click()
  await other.waitForTimeout(2000)
  expect(await kept(other)).toEqual([])
})
