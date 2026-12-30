import { useState } from 'react'
import { Refused } from '@opencomputer/sdk/computer'
import { useS, useSurface } from '../../hooks'
import type { RefusedAsk } from '../../store/surface-state'
import type { ThreadView } from '../../store/views'
import { usePeople } from './people'
import { whyNotChanged } from './publish-form'
import { useAsks, useGrants, type BotAsk } from './use-grants'

// A published bot's asks and the answers to them, the same above the chat's box and on its Settings.

export interface OpenAsk {
  ask: BotAsk
  /** Why the last answer was not taken. */
  why: string | null
  /** Refused as it stood: it is there to be read, and not to be answered. */
  over: boolean
}

/** What a bot waits for its owner's yes to, less what was answered here. */
export function useOpenAsks(bot: string): OpenAsk[] {
  const asks = useAsks(bot)
  const came = useS((s) => s.asks)
  // A refusal ends its ask, so the feed may take that away before it is said why.
  const ended = Object.values(came).filter(
    (c): c is RefusedAsk<BotAsk> =>
      c !== 'answered' &&
      c.over &&
      c.ask.sessionId === bot &&
      !asks.some((a) => a.id === c.ask.id),
  )
  return [
    ...ended,
    ...asks.flatMap((ask) => {
      const c = came[ask.id]
      if (c === 'answered') return []
      return { ask, why: c?.why ?? null, over: c?.over ?? false }
    }),
  ]
}

/** Answers one ask of the bot called `name`. */
export function useAsk({ ask }: OpenAsk, name: ThreadView['title']) {
  const surface = useSurface()
  const people = usePeople()
  const { until, give, grants } = useGrants(ask.sessionId)
  const [value, setValue] = useState('')
  const [sending, setSending] = useState(false)
  const { proposal } = ask
  const { kind, rights, asked } = proposal
  const from = useS((s) => s.rows.session.get(asked.sessionId)?.conversation)
  const secret = kind === 'secret'
  // Yes is the first of the choices, and no the last.
  const options = ask.options ?? []

  const answered = (yes: boolean) => {
    surface.askCame(ask.id, 'answered')
    if (yes) void until(proposal)
  }
  const refused = (why: string, over = false) => {
    setSending(false)
    surface.askCame(ask.id, { ask, why, over })
  }
  const answer = async (option: number) => {
    setSending(true)
    try {
      await surface.bots.needs.answer(ask.sessionId, ask.id, { option })
      answered(option === 0)
    } catch (e) {
      if (!(e instanceof Refused))
        return refused(
          'We couldn’t reach the service, so your answer may not have been taken. Press it again.',
        )
      refused(
        e.reason === 'stale'
          ? `Not added. Who can talk to ${name} changed after it asked, so this no longer says what you’d be agreeing to. It will ask again if it still needs it.`
          : `Not added. ${whyNotChanged(e)}`,
        e.reason === 'stale' || e.reason === 'not_open',
      )
    }
  }
  // The secret itself is the yes: put on the bot's list, it closes the question.
  const giveIt = async () => {
    if (!grants || !value) return
    setSending(true)
    const told = await give(proposal.id, value, !!proposal.file)
    if (told?.failed) return refused(told.text)
    setValue('')
    answered(true)
  }
  return {
    /** Who it was talking with, when that is a member. */
    who: people?.members.find((m) => `user:${m.id}` === from)?.name,
    /** It says all that a yes gives by its name alone: no write, no tools, no secret. */
    reads: kind === 'repository' && rights === 'read',
    secret,
    value,
    setValue,
    sending,
    /** Whether a yes can be pressed. */
    ready: !sending && (!secret || (!!value && !!grants)),
    yesLabel: options[0]?.label,
    noLabel: options[options.length - 1]?.label,
    yes: () => void (secret ? giveIt() : answer(0)),
    no: () => void answer(options.length - 1),
    dismiss: () => surface.askCame(ask.id, 'answered'),
  }
}
