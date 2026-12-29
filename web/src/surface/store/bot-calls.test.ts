import { expect, it } from 'vitest'
import { createStore } from 'zustand/vanilla'
import { Refused, type Bot, type Client } from '@opencomputer/sdk/computer'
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

const bot = (id: string, more: Partial<Bot> = {}) => ({ id, state: 'private', ...more }) as Bot
const BODY = { doc: '', docRev: 1, audience: 'org' as const, grants: [] }
const setup = (bots: object, held: Bot[] = []) => {
  const store = createStore(() => ({ bots: Object.fromEntries(held.map((b) => [b.id, b])) }) as unknown as State)
  const read = () => Promise.resolve({ rows: [] })
  return { store, calls: botCalls({ client: { bots, read } as unknown as Client, store, addUnder: () => {} }) }
}

it('keeps a bot just published, and one just removed, over a list asked for before', async () => {
  let answer: (page: { bots: Bot[] }) => void = () => {}
  const { store, calls } = setup(
    { list: () => new Promise((done) => (answer = done)), publish: () => Promise.resolve(bot('cs_new', { state: 'published' })), delete: () => Promise.resolve() },
    [bot('cs_1'), bot('cs_half', { state: 'publishing' })],
  )
  const reading = calls.readBots()
  await calls.publishBot('cs_1', BODY, 'op_1')
  await calls.removeUnfinished('cs_half')
  answer({ bots: [bot('cs_1'), bot('cs_new', { state: 'publishing' }), bot('cs_half', { state: 'publishing' })] })
  await reading
  expect(store.getState().bots.cs_1.publishedAs).toBe('cs_new')
  expect(store.getState().bots.cs_new.state).toBe('published')
  expect(store.getState().bots.cs_half).toBeUndefined()
})

it('reads the bot a refused publish left, and still says why', async () => {
  const refused = new Refused('not_found', 'x', { bot: 'cs_half' })
  const { store, calls } = setup({ publish: () => Promise.reject(refused), get: (id: string) => Promise.resolve(bot(id, { state: 'publishing' })) })
  await expect(calls.publishBot('cs_1', BODY, 'op_1')).rejects.toBe(refused)
  expect(store.getState().bots.cs_half.state).toBe('publishing')
})

it('takes only "not found" for none, and only a refusal to write for closed', async () => {
  const no = (code: string, reason = 'x') => () => Promise.reject(new Refused(code, reason))
  const talk = (get: unknown, open: unknown) => setup({ conversations: { get, open } }).calls.talkWith('cs_1')
  const there = () => Promise.resolve({ sessionId: 'cs_chat' })

  expect(await setup({ get: no('not_found') }).calls.readBot('cs_1')).toBeNull()
  await expect(setup({ get: no('forbidden') }).calls.readBot('cs_1')).rejects.toThrow()
  expect(await talk(no('not_found'), there)).toEqual({ sid: null, closed: null })
  await expect(talk(no('forbidden'), there)).rejects.toThrow()
  expect(await talk(there, no('refused', 'not_in_audience'))).toEqual({ sid: 'cs_chat', closed: 'not_in_audience' })
  await expect(talk(there, no('unavailable'))).rejects.toThrow()
})
