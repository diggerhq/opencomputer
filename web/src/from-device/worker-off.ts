// `/sw.js` when the off switch is set (on.ts): removes what is held, then
// itself. It answers no request, so every page is the server's again.

interface Extendable extends Event {
  waitUntil(p: Promise<unknown>): void
}
interface Fetch extends Extendable {
  request: Request
}
interface Worker {
  skipWaiting(): Promise<void>
  registration: ServiceWorkerRegistration
  addEventListener(
    type: 'install' | 'activate',
    f: (e: Extendable) => void,
  ): void
  addEventListener(type: 'fetch', f: (e: Fetch) => void): void
}
const worker = self as unknown as Worker

async function remove() {
  const names = await caches.keys()
  await Promise.all(
    names
      .filter(
        (name) => name.startsWith('oc-release:') || name === 'oc-from-device',
      )
      .map((name) => caches.delete(name)),
  )
  await worker.registration.unregister()
}

worker.addEventListener('install', (e) => {
  e.waitUntil(worker.skipWaiting())
  // Chrome at times misses the moment the worker before is idle, and leaves
  // this one waiting until the next open: ask again, as worker.ts does.
  let left = 20
  const again = setInterval(() => {
    if (!left-- || !worker.registration.waiting) clearInterval(again)
    else void worker.skipWaiting()
  }, 500)
})
worker.addEventListener('activate', (e) => e.waitUntil(remove()))
// A page of the release before registers `/sw.js` once it has started
// (page.ts). Done after `remove`, that brings this registration back, with
// this worker already active and never activated again: so remove on every
// open too. It still answers nothing.
worker.addEventListener('fetch', (e) => {
  if (e.request.mode === 'navigate') e.waitUntil(remove())
})
