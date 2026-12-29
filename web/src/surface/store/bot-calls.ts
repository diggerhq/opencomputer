import type { StoreApi } from 'zustand/vanilla'
import { Refused, type Bot, type BotAudience, type Client, type PublishBotBody, type Row } from '@opencomputer/sdk/computer'
import { sayFailure } from './failure-text'
import type { State } from './surface-state'

/** Why a call to the API failed, as the end of a sentence. */
export const whyNot = (e: unknown): string => (e instanceof Refused ? sayFailure(e).replace(/\.$/, '') : 'the service is not reachable right now')

// Bots as the API answers for them: what the feed's rows do not say (whether one is published, for whom, from
// which), kept by id in `state.bots`. These calls are answered at once and never queued: who gets access to what
// is not to be sent later, when nobody is looking.
export function botCalls({ client, store, addUnder }: { client: Client; store: StoreApi<State>; addUnder: (rows: Row[]) => void }) {
  const keep = (...bots: Bot[]) => store.setState((s) => ({ bots: { ...s.bots, ...Object.fromEntries(bots.map((b) => [b.id, b])) } }))
  return {
    /** The API's own calls, for a read or a write one component makes. */
    bots: client.bots,
    /** Reads the person's bots. What cannot be read stays as it was. */
    async readBots() {
      let cursor: string | undefined
      try {
        do {
          const page = await client.bots.list({ archived: 'all', limit: 100, cursor })
          keep(...page.bots)
          cursor = page.nextCursor ?? undefined
        } while (cursor)
      } catch {
        // Offline, or a server without bots: nothing here depends on it being known.
      }
    },
    /** One of the person's bots; null when the server has none for them. Throws when it could not be asked. */
    async readBot(id: string): Promise<Bot | null> {
      try {
        const bot = await client.bots.get(id)
        keep(bot)
        return bot
      } catch (e) {
        if (e instanceof Refused) return null
        throw e
      }
    },
    /** `attempt`: the same for the same press repeated, so an answer lost on the way does not make a second bot. */
    async publishBot(from: string, body: PublishBotBody, attempt: string): Promise<Bot> {
      const bot = await client.bots.publish(from, body, { idempotencyKey: attempt })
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
        if (e instanceof Refused) return { sid: null, closed: null }
        throw e
      }
      addUnder((await client.read<{ rows: Row[] }>(`/work/threads/${encodeURIComponent(sid)}`)).rows)
      try {
        // It is there, so this makes nothing: it is refused to one who may not write.
        await client.bots.conversations.open(bot, 'me')
        return { sid, closed: null }
      } catch (e) {
        if (e instanceof Refused) return { sid, closed: e.reason }
        throw e
      }
    },
    /** The reader's conversation with a bot, made if there is none: for their first message to a teammate's. */
    async startTalk(bot: string): Promise<string> {
      const { sessionId } = await client.bots.conversations.open(bot, 'me')
      addUnder((await client.read<{ rows: Row[] }>(`/work/threads/${encodeURIComponent(sessionId)}`)).rows)
      return sessionId
    },
    async setAudience(id: string, audience: BotAudience) {
      keep(await client.bots.update(id, { audience }))
    },
  }
}

/** A bot others can talk to, or could until its owner left. False until it is known. */
export const isPublished = (bot: Bot | undefined): boolean => bot?.state === 'published' || bot?.state === 'suspended'

/** The open bot published from this one. */
export const publishedAs = (bots: State['bots'], id: string): Bot | undefined => {
  const to = bots[id]?.publishedAs
  return to && bots[to] && !bots[to].endedAt ? bots[to] : undefined
}
