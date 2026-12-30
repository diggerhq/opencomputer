import type { StoreApi } from 'zustand/vanilla'
import { Refused, type Bot, type BotAudience, type BotCard, type Client, type DocRow, type PublishBotBody, type Row } from '@opencomputer/sdk/computer'
import { sayFailure } from './failure-text'
import type { RefusedAsk, State } from './surface-state'

/** Why a call to the API failed, as the end of a sentence. */
export const whyNot = (e: unknown): string => (e instanceof Refused ? sayFailure(e).replace(/\.$/, '') : 'the service is not reachable right now')

// How the API says there is no such bot or conversation for the caller. Any other refusal is a call that failed.
const NONE = new Set(['not_found', 'conversation_not_found', 'session_not_found'])
export const isNone = (e: unknown): boolean => e instanceof Refused && NONE.has(e.code)
// A conversation that is there and not written in any more; anything else (not ready, too many requests) passes.
const isClosed = (e: unknown): e is Refused => e instanceof Refused && (e.code === 'refused' || e.code === 'forbidden')

// Bots as the API answers for them: what the feed's rows do not say (for whom one is published, from
// which), kept by id in `state.bots`. These calls are answered at once and never queued: who gets access to what
// is not to be sent later, when nobody is looking.
export function botCalls({ client, store, addUnder }: { client: Client; store: StoreApi<State>; addUnder: (rows: Row[]) => void }) {
  const keep = (...bots: Bot[]) => store.setState((s) => ({ bots: { ...s.bots, ...Object.fromEntries(bots.map((b) => [b.id, b])) } }))
  // When each bot was last written here. A read asked for before that may answer after it, with what was there before.
  let clock = 0
  const written = new Map<string, number>()
  const wrote = (...ids: string[]) => ids.forEach((id) => written.set(id, ++clock))
  const keepRead = (asked: number, ...bots: Bot[]) => keep(...bots.filter((b) => (written.get(b.id) ?? 0) <= asked))
  const calls = {
    /** The API's own calls, for a read or a write one component makes. */
    bots: client.bots,
    /** Reads the person's bots. What cannot be read stays as it was. */
    async readBots() {
      let cursor: string | undefined
      try {
        do {
          const asked = clock
          const page = await client.bots.list({ archived: 'all', limit: 100, cursor })
          keepRead(asked, ...page.bots)
          cursor = page.nextCursor ?? undefined
        } while (cursor)
      } catch {
        // Offline, or a server without bots: nothing here depends on it being known.
      }
    },
    /** The cards of every published bot the person may talk to, their own among them. */
    async readCards(): Promise<BotCard[]> {
      const cards: BotCard[] = []
      let cursor: string | undefined
      do {
        const page = await client.bots.cards({ limit: 100, cursor })
        cards.push(...page.cards)
        cursor = page.nextCursor ?? undefined
      } while (cursor)
      return cards
    },
    /** One of the person's bots; null when the server has none for them. Throws when it could not be asked. */
    async readBot(id: string): Promise<Bot | null> {
      try {
        const asked = clock
        const bot = await client.bots.get(id)
        keepRead(asked, bot)
        return bot
      } catch (e) {
        if (isNone(e)) return null
        throw e
      }
    },
    /** `attempt`: the same for the same press repeated, so an answer lost on the way does not make a second bot. */
    async publishBot(from: string, body: PublishBotBody, attempt: string): Promise<Bot> {
      let bot: Bot
      try {
        bot = await client.bots.publish(from, body, { idempotencyKey: attempt })
      } catch (e) {
        // Refused part way: the bot it left is there, unfinished, and says so.
        const { bot: left } = (e instanceof Refused ? (e.detail ?? {}) : {}) as { bot?: unknown }
        if (typeof left === 'string') await calls.readBot(left).catch(() => null)
        throw e
      }
      wrote(from, bot.id)
      const was = store.getState().bots[from]
      keep(bot, ...(was ? [{ ...was, publishedAs: bot.id }] : []))
      return bot
    },
    /**
     * The reader's conversation with a teammate's bot, whose own row they are never sent: its id, null when they have
     * none yet, and why they can no longer write in it, if so. Reading makes none.
     */
    async talkWith(bot: string): Promise<{ sid: string | null; closed: string | null }> {
      let sid: string
      try {
        sid = (await client.bots.conversations.get(bot, 'me')).sessionId
      } catch (e) {
        if (isNone(e)) return { sid: null, closed: null }
        throw e
      }
      addUnder((await client.read<{ rows: Row[] }>(`/work/threads/${encodeURIComponent(sid)}`)).rows)
      try {
        // It is there, so this makes nothing: it is refused to one who may not write.
        await client.bots.conversations.open(bot, 'me')
        return { sid, closed: null }
      } catch (e) {
        if (isClosed(e)) return { sid, closed: e.reason }
        throw e
      }
    },
    /** The reader's conversation with a bot, made if there is none: for their first message to a teammate's. */
    async startTalk(bot: string): Promise<string> {
      const { sessionId } = await client.bots.conversations.open(bot, 'me')
      addUnder((await client.read<{ rows: Row[] }>(`/work/threads/${encodeURIComponent(sessionId)}`)).rows)
      return sessionId
    },
    /** A bot's Doc as the platform has it now, for one who knows of a revision the feed has not brought yet. */
    async readDoc(bot: string): Promise<DocRow> {
      return (await client.read<{ doc: DocRow }>(`/work/threads/${encodeURIComponent(bot)}/doc`)).doc
    },
    /** Resolves once the server has it. The thread's own name comes with the feed. */
    async renameBot(id: string, name: string) {
      const bot = await client.bots.update(id, { name })
      wrote(id)
      keep(bot)
    },
    /** What came of answering one of a bot's asks. */
    askCame(id: string, to: 'answered' | RefusedAsk) {
      store.setState((s) => ({ asks: { ...s.asks, [id]: to } }))
    },
    async setAudience(id: string, audience: BotAudience) {
      const bot = await client.bots.update(id, { audience })
      wrote(id)
      keep(bot)
    },
    /** Takes away a bot whose publishing never finished: nobody has talked to it, so nothing is kept. */
    async removeUnfinished(id: string) {
      await client.bots.delete(id)
      wrote(id)
      store.setState((s) => ({ bots: Object.fromEntries(Object.entries(s.bots).filter(([k]) => k !== id)) }))
    },
  }
  return calls
}

/** Whether publishing it has not finished: nobody can talk to it, its owner included. */
export const isUnfinished = (bot: Bot | undefined): boolean => bot?.state === 'publishing' && !bot.endedAt

/** What a publish of this one left unfinished. Publishing it again finishes that one. */
export const unfinishedOf = (bots: State['bots'], id: string): Bot | undefined => Object.values(bots).find((b) => b.publishedFrom === id && isUnfinished(b))

/** The open bot published from this one. */
export const publishedAs = (bots: State['bots'], id: string): Bot | undefined => {
  const to = bots[id]?.publishedAs
  return to && bots[to] && !bots[to].endedAt ? bots[to] : undefined
}
