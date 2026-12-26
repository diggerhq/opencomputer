import { forgetReleases, inTime, takeOver, worker } from './worker-scope'

// `/sw.js` when the off switch is set (on.ts): takes the place of the worker
// before and removes what it held. It listens for no request, so every page
// and file is the server's again.
//
// It stays registered, doing nothing. If it unregistered, a page of the
// release before would bring it back by registering `/sw.js` (page.ts), and
// Chrome then never asks the server for a newer one: the switch could not be
// turned on again.

worker.addEventListener('install', (e) => e.waitUntil(takeOver()))
worker.addEventListener('activate', (e) =>
  e.waitUntil(inTime(forgetReleases())),
)
