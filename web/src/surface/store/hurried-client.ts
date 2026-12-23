import { createClient, type Client, type Signal, type Storage } from '@opencomputer/sdk/computer'
import type { Host } from '../host'

// The surface's client, whose waits can be cut short when the network is back.
export function hurriedClient(host: Host, storage: Storage): { client: Client; hurry: () => void } {
  // The client's waits (reconnect, retry), held so they can be cut short when
  // the network comes back (`hurry`).
  const waits = new Map<number, { fn: () => void; h: ReturnType<typeof setTimeout> }>()
  let waitIds = 0
  const client: Client = createClient({
    principal: host.principal,
    fetch: (path, init) => host.api.fetch(path, init),
    connect: () => host.connect(),
    storage,
    // A reload draws the open thread from the device; signing out removes it (./kept.ts).
    keepEvents: true,
    // This tree reads threads with parents; the tree beside it (`../surface`) does not say so and is sent tracks.
    things: true,
    uploadTo: host.api.uploadTo ? (url, req) => host.api.uploadTo!(url, req) : undefined,
    visible: typeof document === 'undefined' ? undefined : pageVisible(),
    lock:
      typeof navigator !== 'undefined' && navigator.locks
        ? (name, fn) => navigator.locks.request(name, fn)
        : undefined,
    setTimeout: (fn, ms) => {
      const id = ++waitIds
      waits.set(id, { fn, h: setTimeout(() => (waits.delete(id), fn()), ms) })
      return id
    },
    clearTimeout: (id) => {
      const w = waits.get(id as number)
      if (w) clearTimeout(w.h)
      waits.delete(id as number)
    },
  })
  // The network may be back: an offline client reconnects (and retries) now,
  // not at the end of its backoff.
  const hurry = () => {
    if (client.status.get() === 'online') return
    for (const [id, w] of [...waits]) {
      clearTimeout(w.h)
      waits.delete(id)
      w.fn()
    }
  }
  return { client, hurry }
}

// Whether the page is shown: the client measures Live's clock only then (design 022, 8.2).
function pageVisible(): Signal<boolean> {
  const get = () => document.visibilityState === 'visible'
  return {
    get,
    subscribe(cb) {
      const changed = () => cb(get())
      document.addEventListener('visibilitychange', changed)
      return () => document.removeEventListener('visibilitychange', changed)
    },
  }
}
