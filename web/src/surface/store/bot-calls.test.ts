import { expect, it } from 'vitest'
import { createStore } from 'zustand/vanilla'
import type { Bot, Client } from '@opencomputer/sdk/computer'
import { botCalls } from './bot-calls'
import type { State } from './surface-state'

it('keeps what was saved over a list asked for before it', async () => {
  const bot = (audience: unknown) => ({ id: 'cs_1', state: 'published', audience }) as Bot
  let answer: (page: { bots: Bot[] }) => void = () => {}
  const list = () => new Promise((done) => (answer = done))
  const update = (_: string, { audience }: { audience: unknown }) => Promise.resolve(bot(audience))
  const store = createStore(() => ({ bots: {} }) as State)
  const calls = botCalls({ client: { bots: { list, update } } as unknown as Client, store, addUnder: () => {} })

  const reading = calls.readBots()
  await calls.setAudience('cs_1', { people: ['usr_1'] })
  answer({ bots: [bot('org')] })
  await reading
  expect(store.getState().bots.cs_1.audience).toEqual({ people: ['usr_1'] })

  const again = calls.readBots()
  answer({ bots: [bot('org')] })
  await again
  expect(store.getState().bots.cs_1.audience).toBe('org')
})
