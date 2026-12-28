import { CONFIRMED, FAILED, OPENED, RELEASES, STATE } from './names'
import { forgetReleases, inTime, takeOver, worker } from './worker-scope'

// The app opened from the device (work 178): `/sw.js`, built by
// scripts/from-device.ts for each release, with that release's HTML inside it.
//
// It holds code and never an API answer, a message or a file. What keeps a bad
// release from staying:
// - The browser fetches `/sw.js` itself on each open, whatever the app does.
// - A release is used only once all of its files are held, and its HTML and
//   files are one set.
// - A page opened from the device says when it has started (page.ts). One that
//   did not is followed by an open from the network; twice, and the release is
//   not opened from the device again.
// - A copy the server has not confirmed for three days is not used.
// - Whatever fails in here, or does not answer in time, the network answers.

/** Written in by the build. */
declare const RELEASE: { id: string; html: string; files: string[] }

const HELD = RELEASES + RELEASE.id
const KEEP_MS = 3 * 86_400_000
const AGAIN_MS = 10_000
const MAX_FAILED = 2

const isCode = (r: Response) =>
  r.ok && !(r.headers.get('content-type') ?? 'text/html').includes('text/html')

const readNumber = async (cache: Cache, key: string) =>
  Number(await (await cache.match(key))?.text()) || 0
const markConfirmed = (cache: Cache) =>
  cache.put(CONFIRMED, new Response(String(Date.now())))

async function install() {
  try {
    const cache = await caches.open(HELD)
    await Promise.all(
      RELEASE.files.map(async (file) => {
        // A name carries its content's hash: one an earlier release held is the same file.
        const res =
          (await caches.match(file, { ignoreVary: true })) ??
          (await fetch(file))
        // A missing file is answered with the page.
        if (!isCode(res)) throw new Error(`not held: ${file}`)
        await cache.put(file, res)
      }),
    )
    await markConfirmed(cache)
  } catch (error) {
    // The browser drops this worker, keeps the one before, and tries again on a later open.
    await caches.delete(HELD)
    throw error
  }
  await takeOver()
}

async function activate() {
  // The release before stays, for the tabs still open on it: the last one
  // confirmed, as an install cut short leaves a cache that never was.
  let kept = false
  for (const name of (await caches.keys()).reverse()) {
    if (!name.startsWith(RELEASES) || name === HELD) continue
    if (!kept && (await (await caches.open(name)).match(CONFIRMED))) kept = true
    else await caches.delete(name)
  }
  // What an earlier release did is not held against this one.
  await caches.delete(STATE)
}

// When this worker last opened a page from the device.
let last = 0

async function fromDevice(request: Request): Promise<Response | null> {
  if (!(await caches.has(HELD))) return null
  const [held, state] = await Promise.all([
    caches.open(HELD),
    caches.open(STATE),
  ])
  if (Date.now() - (await readNumber(held, CONFIRMED)) > KEEP_MS) return null
  // Reloaded twice in a row: they want what the server has.
  if (request.cache === 'no-cache' && Date.now() - last < AGAIN_MS) return null
  const failed = await readNumber(state, FAILED)
  if (await state.match(OPENED)) {
    await state.put(FAILED, new Response(String(failed + 1)))
    await state.delete(OPENED)
    return null
  }
  if (failed >= MAX_FAILED) return null
  // Written before the page is given, so that the page cannot answer first.
  await state.put(OPENED, new Response())
  last = Date.now()
  return new Response(RELEASE.html, {
    headers: { 'content-type': 'text/html; charset=utf-8' },
  })
}

// Storage did not answer in time: until it does, files are not asked of it, so
// that a page waits once and not for each file in turn.
let hangs = false

async function heldFile(path: string): Promise<Response | null> {
  if (hangs) return null
  let answered = false
  const asked = caches.match(path, { ignoreVary: true }).finally(() => {
    answered = true
    hangs = false
  })
  const held = await inTime(asked)
  hangs = !answered
  return held ?? null
}

async function confirmHeld() {
  if (await caches.has(HELD)) await markConfirmed(await caches.open(HELD))
}

/**
 * Beside the browser's own check, which a server without this file fails and so
 * never ends. It waits for storage no longer than a page does: a worker still
 * busy is not replaced, not by the off switch either.
 */
async function askServer() {
  const res = await fetch('/sw.js', { cache: 'no-store' }).catch(() => null)
  if (!res?.ok) return
  if (!isCode(res)) {
    // The server has no worker any more, as after a rollback: this one ends.
    // Unregistered first, as storage may never answer.
    await worker.registration.unregister()
    await inTime(forgetReleases())
  } else if ((await res.text()).includes(`"id":"${RELEASE.id}"`)) {
    await inTime(confirmHeld())
  } else await worker.registration.update()
}

// The work page, and `/` when it carries nothing the server should see.
const isApp = ({ pathname, search }: URL) =>
  /^\/computer\/work(\/|$)/.test(pathname) || (pathname === '/' && !search)

worker.addEventListener('install', (e) => {
  // The API's requests go past this worker. A browser replaces a worker only
  // when it is idle, and holds a reload until then: a page that never stops
  // asking would keep both the new release and the reload waiting.
  e.addRoutes?.([
    { condition: { urlPattern: { pathname: '/api/*' } }, source: 'network' },
  ]).catch(() => {})
  e.waitUntil(install())
})
// Pages wait until this is over.
worker.addEventListener('activate', (e) => e.waitUntil(inTime(activate())))
worker.addEventListener('fetch', (e) => {
  const { request } = e
  const url = new URL(request.url)
  if (request.method !== 'GET' || url.origin !== location.origin) return
  if (url.pathname.startsWith('/assets/')) {
    e.respondWith(heldFile(url.pathname).then((held) => held ?? fetch(request)))
  } else if (request.mode === 'navigate' && isApp(url)) {
    e.respondWith(
      inTime(fromDevice(request)).then((page) => page ?? fetch(request)),
    )
    e.waitUntil(askServer().catch(() => {}))
  }
})
