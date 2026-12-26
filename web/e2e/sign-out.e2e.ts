import { expect, test, type Page } from '@playwright/test'

// Signing out leaves no conversation on the device (work 178). The demo host's
// `long` thread is 2,000 messages. No CI workflow runs this: `npm run e2e`.

const SID = 'cs_0pmnvt9w0pba00an'

async function open(page: Page) {
  await page.goto(`/computer/work/t/${SID}?fake=long`)
  await expect(page.locator('[data-conversation] [data-index]').last()).toContainText('(1000)')
}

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

test('signing out removes the conversations kept on the device, in every tab', async ({ page, context }) => {
  await open(page)
  const other = await context.newPage()
  await open(other)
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
