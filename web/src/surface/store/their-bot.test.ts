import { describe, expect, it } from 'vitest'
import type { Row } from '@opencomputer/sdk/computer'
import { Draft, emptyRows } from './rows'
import { talkWithTheirs, theirBotOf, threadView, visitorOf } from './views'

const row = (id: string, owner: string, more: object = {}) =>
  ({ kind: 'session', id, version: 1, title: id, owner: { id: owner, name: owner }, role: null, status: 'idle', inbox: [], asks: [], lastAgentSeq: 0, parentSession: null, conversation: null, createdAt: '2026-12-01T00:00:00Z', lastActiveAt: '2026-12-01T00:00:00Z', ...more }) as unknown as Row
const rowsOf = (...rows: Row[]) => {
  const d = new Draft(emptyRows())
  rows.forEach((r) => d.set(r))
  return d.done()
}

describe('a conversation between a bot’s owner and another member', () => {
  // A teammate's bot: its row is never sent, only the reader's own chat with it.
  const theirs = rowsOf(row('cs_chat', 'usr_dana', { parentSession: 'cs_danabot', conversation: 'user:usr_me' }))
  // The reader's bot, with a teammate's chat, the reader's own and a thread of the bot's.
  const mine = rowsOf(
    row('cs_bot', 'usr_me', { bot: true, published: true }),
    row('cs_toms', 'usr_me', { parentSession: 'cs_bot', conversation: 'user:usr_tom' }),
    row('cs_own', 'usr_me', { parentSession: 'cs_bot', conversation: 'user:usr_me' }),
    row('cs_work', 'usr_me', { parentSession: 'cs_bot' }),
  )

  it('is known by the chat’s own id for the bot it is with', () => {
    expect(theirBotOf(theirs, 'usr_me', 'cs_chat')).toBe('cs_danabot')
    expect(talkWithTheirs(theirs, 'usr_me', 'cs_danabot')?.id).toBe('cs_chat')
    expect(talkWithTheirs(theirs, 'usr_me', 'cs_other')).toBeNull()
    for (const id of ['cs_bot', 'cs_toms', 'cs_own', 'cs_work', 'cs_none']) expect(theirBotOf(mine, 'usr_me', id)).toBeNull()
  })

  it('is another’s to the owner only where another holds it', () => {
    expect(visitorOf(mine, 'usr_me', 'cs_toms')).toBe('usr_tom')
    for (const id of ['cs_bot', 'cs_own', 'cs_work', 'cs_none']) expect(visitorOf(mine, 'usr_me', id)).toBeNull()
    expect(visitorOf(theirs, 'usr_me', 'cs_chat')).toBeNull()
  })

  it('is neither one’s to end or delete', () => {
    expect(threadView(theirs, 'usr_me', 'cs_chat')?.shared).toBe(true)
    expect(threadView(mine, 'usr_me', 'cs_toms')?.shared).toBe(true)
    for (const id of ['cs_bot', 'cs_own', 'cs_work']) expect(threadView(mine, 'usr_me', id)?.shared).toBe(false)
  })
})
