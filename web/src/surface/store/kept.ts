// The conversations the client keeps on this device (`keepEvents`, spec 26.3), under `ev/` in each
// principal's database (./idb.ts). Signing out removes them for everyone who signed in here, and
// stops every open tab from writing them again. Unsent messages and drafts are not touched: nothing
// else holds them.

export const DATABASES = 'oc-things:'
const KEPT = 'ev/'

let signedOut = false
const tabs = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel('oc-things')
if (tabs) {
  tabs.onmessage = (e) => {
    if (e.data !== 'signed-out') return
    signedOut = true
    // Again from here: a write of this tab may have landed after the other's removal.
    void removeAll()
  }
}

/** Whether a write of `key` is let through: not a conversation's, once signed out. */
export const mayKeep = (key: string) => !(signedOut && key.startsWith(KEPT))

/** Called on sign-out. Never throws, and never holds up the way out for long. */
export async function forgetConversations(): Promise<void> {
  signedOut = true
  tabs?.postMessage('signed-out')
  await Promise.race([removeAll(), new Promise((r) => setTimeout(r, 2000))])
}

async function removeAll(): Promise<void> {
  try {
    const names = (await indexedDB.databases()).map((d) => d.name ?? '')
    await Promise.allSettled(names.filter((n) => n.startsWith(DATABASES)).map(remove))
  } catch {
    // No IndexedDB here (a private window): nothing was kept.
  }
}

function remove(name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name)
    req.onerror = () => reject(req.error ?? new Error('IndexedDB open failed'))
    req.onsuccess = () => {
      const db = req.result
      const done = (fn: () => void) => () => (db.close(), fn())
      if (!db.objectStoreNames.contains('kv')) return done(resolve)()
      const tx = db.transaction('kv', 'readwrite')
      tx.objectStore('kv').delete(IDBKeyRange.bound(KEPT, KEPT + '\uffff'))
      tx.oncomplete = done(resolve)
      tx.onabort = done(() => reject(tx.error ?? new Error('IndexedDB transaction aborted')))
    }
  })
}
