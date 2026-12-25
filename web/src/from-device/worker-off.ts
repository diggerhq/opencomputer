// `/sw.js` when the off switch is set (on.ts): removes what is held, then
// itself. It answers no request, so every page is the server's again.

interface Extendable extends Event {
  waitUntil(p: Promise<unknown>): void
}
interface Worker {
  skipWaiting(): Promise<void>
  registration: ServiceWorkerRegistration
  addEventListener(
    type: 'install' | 'activate',
    f: (e: Extendable) => void,
  ): void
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

worker.addEventListener('install', (e) => e.waitUntil(worker.skipWaiting()))
worker.addEventListener('activate', (e) => e.waitUntil(remove()))
