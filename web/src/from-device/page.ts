// The page's side of opening from the device (work 178); see worker.ts.

import { OPENED, STATE } from './names'
import { FROM_DEVICE } from './on'

/** The worker is registered this long after the app has started, so that it competes with nothing the person waits for. */
export const SETTLE_MS = 5_000
const LOOK_MS = 15 * 60_000
const STORAGE_MS = 500

/** Whether the HTML came from the device. The build marks the copy the worker holds. */
export const openedFromDevice = () =>
  document.documentElement.dataset.from === 'device'

/** This release runs here: note it, so that its copy goes on being opened from the device. */
export function noteReleaseWorks() {
  if (openedFromDevice() && 'caches' in window)
    void caches.delete(STATE).catch(() => {})
}

let started = false

/** The app is on the screen: this release works here. From now on it is held, and kept current. */
export function appStarted() {
  if (started || !FROM_DEVICE || !import.meta.env.PROD) return
  if (import.meta.env.VITE_PREVIEW === '1' || !('serviceWorker' in navigator))
    return
  started = true
  noteReleaseWorks()
  setTimeout(() => {
    navigator.serviceWorker
      .register('/sw.js', { updateViaCache: 'none' })
      .then(keepCurrent)
      .catch(() => {})
  }, SETTLE_MS)
}

// A tab left open for days looks for a new release when it is returned to, so
// that the next open is of that one.
function keepCurrent(registration: ServiceWorkerRegistration) {
  let looked = Date.now()
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return
    if (Date.now() - looked < LOOK_MS) return
    looked = Date.now()
    registration.update().catch(() => {})
  })
}

/**
 * Reload with the server's page, not the device's: what is held may be what is
 * wrong. It is noted as an open that did not start, so it counts towards the
 * release no longer being opened from the device (worker.ts).
 */
export function reloadFromServer() {
  const told =
    'caches' in window
      ? caches.open(STATE).then((c) => c.put(OPENED, new Response()))
      : Promise.resolve()
  const reload = () => window.location.reload()
  // Storage that never answers must not keep the person on a broken page.
  void Promise.race([told, new Promise((r) => setTimeout(r, STORAGE_MS))]).then(
    reload,
    reload,
  )
}
