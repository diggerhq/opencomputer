import { RELEASES, STATE } from './names'

// What both workers share: worker.ts, and worker-off.ts when the off switch is set.

export interface Extendable extends Event {
  waitUntil(p: Promise<unknown>): void
}
export interface Install extends Extendable {
  // Not in every browser.
  addRoutes?(rules: unknown[]): Promise<void>
}
export interface Fetch extends Extendable {
  request: Request
  respondWith(r: Promise<Response>): void
}
// The page's types are the ones loaded here, and they have no worker's scope.
interface WorkerScope {
  skipWaiting(): Promise<void>
  registration: ServiceWorkerRegistration
  addEventListener(type: 'install', f: (e: Install) => void): void
  addEventListener(type: 'activate', f: (e: Extendable) => void): void
  addEventListener(type: 'fetch', f: (e: Fetch) => void): void
}
export const worker = self as unknown as WorkerScope

const ASK_AGAIN_MS = 500
const ASK_AGAIN_TIMES = 20

/** Take the place of the worker before, without waiting for its tabs to close. */
export async function takeOver() {
  await worker.skipWaiting()
  // Chrome at times misses the moment the worker before is idle, and leaves
  // this one waiting until the next open: ask again.
  let left = ASK_AGAIN_TIMES
  const again = setInterval(() => {
    if (!left-- || !worker.registration.waiting) clearInterval(again)
    else void worker.skipWaiting()
  }, ASK_AGAIN_MS)
}

const STORAGE_MS = 1_000

/**
 * What storage answers, or null when it fails or does not answer in time.
 * Pages wait on what these workers do, and storage can hang rather than fail.
 */
export function inTime<T>(asked: Promise<T>): Promise<T | null> {
  return Promise.race([
    asked.catch(() => null),
    new Promise<null>((done) => setTimeout(done, STORAGE_MS, null)),
  ])
}

export async function forgetReleases() {
  const names = await caches.keys()
  await Promise.all(
    names
      .filter((name) => name.startsWith(RELEASES) || name === STATE)
      .map((name) => caches.delete(name)),
  )
}
