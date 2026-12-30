import type { StoreApi } from 'zustand/vanilla'
import type { Attachment, Capabilities, Client, Review, Row, SearchReply, ThreadsPage } from '@opencomputer/sdk/computer'
import type { State } from './surface-state'
import type { Subscription } from './subscription'

// The surface's reads that are not streams: Earlier's pages, search, a
// result's review, diff and file, what a session may be started with, what a bot has used, and the
// store's row of a file the agent sent.
// And one write that is not a queued mutation: stopping a device.
export function serverReads({
  client,
  fetch,
  store,
  addUnder,
  toast,
}: {
  client: Client
  // The API's own fetch, for a read that is bytes, not JSON.
  fetch: (path: string, init?: RequestInit) => Promise<Response>
  store: StoreApi<State>
  // Rows read by query are held beneath the feed's.
  addUnder: (rows: Row[]) => void
  toast: (t: { text: string; tone?: 'error' }) => void
}) {
  const get = store.getState
  const set = store.setState
  // One read of the capabilities at a time, whoever asks.
  let capabilities: Promise<Capabilities> | null = null
  async function loadFold(next: 'earlierNext' | 'doneNext', done: '0' | '1', failed: string) {
    const before = get()[next]
    if (before === null) return
    const q = new URLSearchParams({ earlier: '1', done, limit: '50' })
    if (before) q.set('before', before)
    try {
      const page = await client.read<ThreadsPage>(`/work/threads?${q}`)
      set({ [next]: page.next } as Pick<State, typeof next>)
      addUnder(page.rows)
    } catch {
      // Offline: the fold shows what is held. Online, a failed read says so.
      if (get().status === 'online') toast({ text: failed, tone: 'error' })
    }
  }
  return {
    // Each fold reads its own pages, so what a fold counts is what opens under it.
    loadEarlier: () => loadFold('earlierNext', '0', 'Could not load earlier threads'),
    loadDone: () => loadFold('doneNext', '1', 'Could not load done threads'),
    async search(q: string) {
      const reply = await client.read<SearchReply>(`/work/search?q=${encodeURIComponent(q)}&limit=20`)
      addUnder(reply.rows)
      return reply.rows
    },
    async review(resultId: string) {
      return (await client.read<{ review: Review }>(`/work/results/${resultId}/review`)).review
    },
    // What a session may be started with or changed to (the model and effort pickers).
    // Whether files can be attached is kept in the store from here, for the
    // composers (each has the pickers, which ask); a server that does not say
    // can take them.
    capabilities(): Promise<Capabilities> {
      capabilities ??= client
        .read<{ capabilities: Capabilities }>('/capabilities')
        .then(({ capabilities: c }) => {
          const canAttach = c.features?.attachments !== false
          if (canAttach !== get().canAttach) set({ canAttach })
          return c
        })
        .finally(() => (capabilities = null))
      return capabilities
    },
    // What a bot was seen to use, a page of it: for its owner (design 031 3.4).
    botUses: (bot: string, cursor?: string) => client.bots.uses(bot, { limit: 20, cursor }),
    // The subscription the person's threads run on: null when they have none, or the server does not say.
    async subscription(): Promise<Subscription | null> {
      return (await client.read<{ subscription?: Subscription | null }>('/me')).subscription ?? null
    },
    async diff(resultId: string) {
      return (await client.read<{ head: string; diff: string }>(`/work/results/${resultId}/diff`)).diff
    },
    // A file the agent sent (send_file in a session with no Slack thread), as it is in the workspace.
    async file(resultId: string) {
      const reply = await fetch(`/work/results/${resultId}/file`)
      if (!reply.ok) {
        let detail = ''
        try {
          const body = (await reply.json()) as {
            error?: { message?: string }
            message?: string
          }
          detail = body.error?.message ?? body.message ?? ''
        } catch {
          // A non-JSON failure still carries its status.
        }
        const error = new Error(detail || `file: ${reply.status}`) as Error & {
          status: number
        }
        error.status = reply.status
        throw error
      }
      return reply.blob()
    },
    // The store's row of a file (design 022 5.1): null while there is none (the
    // agent's upload has not made it yet). Read by refetch until piece 7 pushes it.
    async attachment(sid: string, id: string): Promise<Attachment | null> {
      const reply = await fetch(`/sessions/${sid}/attachments/${id}`)
      if (reply.status === 404) return null
      if (!reply.ok) throw new Error(`attachment ${id}: HTTP ${reply.status}`)
      return ((await reply.json()) as { attachment: Attachment }).attachment
    },
    // The Device tab's Stop: the edge deletes the device and marks its result
    // ended, which the feed brings back. Not queued: a stop sent later is no use.
    async stopDevice(resultId: string) {
      const reply = await fetch(`/work/results/${resultId}/stop`, { method: 'POST' }).catch(() => null)
      if (reply?.ok) return true
      let detail = ''
      try {
        detail = ((await reply?.json()) as { error?: { message?: string } } | undefined)?.error?.message ?? ''
      } catch {
        // A non-JSON failure: the toast says only that it failed.
      }
      toast({ text: `Could not stop the device${detail ? `: ${detail.replace(/\.$/, '')}` : ''}`, tone: 'error' })
      return false
    },
  }
}
