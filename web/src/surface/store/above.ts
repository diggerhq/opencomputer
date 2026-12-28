import type { StoreApi } from 'zustand/vanilla'
import type { ApiEvent, Client, EventPage } from '@opencomputer/sdk/computer'
import type { Above, State } from './surface-state'

// What a bot's page shows above its line (design 028 8.3): the thread a person talked in before it became a
// bot. That is the end of no log, so it is not a watched window (conversations.ts): it is read backwards
// from where the thread became a bot (`botFromSeq` on its row), a page as the reader nears the top, by that
// log's own places. Its sequence numbers are never compared with the conversation's below the line.

const PAGE = 500

/**
 * The events of the turns a person was in: begun by a person's message or answer. What the bot did by itself
 * (a schedule's run, a report from below, the platform's wake) is not part of what was said to the person.
 */
export function personTurns(events: readonly ApiEvent[]): ApiEvent[] {
  const turns = new Set<string>()
  for (const e of events) {
    if (!e.turnId) continue
    const d = (e.data ?? {}) as { cause?: unknown; runId?: unknown }
    if (e.type === 'turn.started') {
      if (typeof d.cause === 'string' && (d.cause === 'person' || d.cause.startsWith('answer:'))) turns.add(e.turnId)
    } else if (e.type === 'message.received') {
      const a = e.actor
      if (a && a.via !== 'agent' && a.via !== 'platform' && a.id !== 'platform' && !d.runId) turns.add(e.turnId)
    }
  }
  return events.filter((e) => e.turnId && turns.has(e.turnId))
}

export function readAbove({ client, store }: { client: Client; store: StoreApi<State> }) {
  const get = store.getState
  // Where each bot's next page ends: unset before the first, null at the log's start.
  const before = new Map<string, string | null>()
  const reading = new Set<string>()
  const page = (bot: string, q: string) => client.read<EventPage>(`/sessions/${encodeURIComponent(bot)}/events?${q}&limit=${PAGE}`)
  const add = (bot: string, events: ApiEvent[], hasEarlier: boolean) => {
    const was = get().above[bot]?.events ?? []
    const bySeq = new Map([...was, ...events].map((e) => [e.seq, e]))
    const next: Above = { events: [...bySeq.values()].sort((a, b) => a.seq - b.seq), hasEarlier }
    store.setState({ above: { ...get().above, [bot]: next } })
  }

  /** One page more of what is above the line of `bot`, which became a bot at `from` of its own log. */
  async function earlier(bot: string, from: number): Promise<void> {
    const at = before.get(bot)
    if (at === null || reading.has(bot)) return
    reading.add(bot)
    try {
      const back = await page(bot, `before=${encodeURIComponent(at ?? String(from + 1))}`)
      let events = back.events
      // Once: a person's turn that began before the thread was a bot may end after the mark, which is the
      // log's end as the organization saw it then (028 4.1). One page forwards holds it.
      if (at === undefined && back.cursor) {
        const on = await page(bot, `after=${encodeURIComponent(back.cursor)}`).catch(() => null)
        if (on) events = [...events, ...on.events]
      }
      before.set(bot, back.earlier ?? null)
      add(bot, events, !!back.earlier)
    } catch {
      // Not read: asked for again when the reader is next near the top.
    } finally {
      reading.delete(bot)
    }
  }
  return { earlier }
}
