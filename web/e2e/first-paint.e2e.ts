import { expect, test } from '@playwright/test'

// What the HTML does alone, before any of the app's code is here (work 178,
// scripts/first-paint.ts): the entry script never arrives in these tests.

const APP = 'http://localhost:5199'
const OUTLINE = '#root [data-slot="work-skeleton"]'

test.beforeEach(async ({ page }) => {
  await page.route(
    (url) => url.origin !== APP || /^\/assets\/index-.*\.js$/.test(url.pathname),
    (route) => route.abort(),
  )
})

const work = /\/assets\/(web|host-web)-[^/]*\.js$/

for (const [path, outline, code] of [
  ['/computer/work/t/cs_0pmnvt9w0pba00an', true, true],
  // Work only on a device that has used it: until then, no code is fetched for it.
  ['/', true, false],
  ['/billing', false, false],
  ['/computer/workspace', false, false],
] as const)
  test(`${path} ${outline ? 'draws' : 'has no'} outline and ${code ? 'fetches' : 'leaves'} the work page's code`, async ({ page }) => {
    const asked = new Set<string>()
    page.on('request', (r) => {
      const name = work.exec(new URL(r.url()).pathname)?.[1]
      if (name) asked.add(name)
    })
    await page.goto(APP + path)
    await expect(page.locator(OUTLINE)).toHaveCount(outline ? 1 : 0)
    if (outline) await expect(page.locator(OUTLINE)).toBeVisible()
    await expect.poll(() => [...asked].sort()).toEqual(code ? ['host-web', 'web'] : [])
  })
