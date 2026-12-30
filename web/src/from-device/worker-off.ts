import { forgetReleases, inTime, takeOver, worker } from './worker-scope'

// `/sw.js` when the off switch is set (on.ts): takes the place of the worker
// before and removes what it held. It listens for no request, so every page
// and file is the server's again.
//
// It stays registered, doing nothing. If it unregistered, a page of the
// release before would bring it back by registering `/sw.js` (page.ts), and
// Chrome then never asks the server for a newer one: the switch could not be
// turned on again.

// It waits first. With nothing to install it would take over while the page that
// brought it still asks for its scripts, and Chrome at times drops one of those
// requests: the script neither loads nor fails, and the page stays on its first
// paint until it is reloaded (6 of 1,067 opens; none of 1,292 with the wait).
const LOADED_MS = 3_000

async function install() {
  await new Promise((done) => setTimeout(done, LOADED_MS))
  await takeOver()
}

worker.addEventListener('install', (e) => e.waitUntil(install()))
worker.addEventListener('activate', (e) =>
  e.waitUntil(inTime(forgetReleases())),
)
