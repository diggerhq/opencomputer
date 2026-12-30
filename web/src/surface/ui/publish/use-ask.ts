import { useState } from 'react'
import { Refused } from '@opencomputer/sdk/computer'
import { useS, useSurface } from '../../hooks'
import type { ThreadView } from '../../store/views'
import { usePeople } from './people'
import { whyNotChanged } from './publish-form'
import { useAsks, useGrants, type BotAsk, type Told } from './use-grants'

// A published bot's asks and the answers to them, the same above the chat's box and on its Settings.

export interface OpenAsk {
  ask: BotAsk
  /** Why the last answer was not taken. */
  why: string | null
  onAnswered: (yes: boolean) => void
  onRefused: (why: string) => void
  /** Gives the secret it asks for, or says why not; null until what it can use is read. */
  onGive: ((value: string) => Promise<Told | null>) | null
  onDismiss: () => void
}

/** What a bot waits for its owner's yes to, less what was answered here. */
export function useOpenAsks(bot: string): OpenAsk[] {
  const asks = useAsks(bot)
  const { until, give, grants } = useGrants(bot)
  // Answered here, until the feed says so; and what a refused answer said, whose need may be gone.
  const [answered, setAnswered] = useState<ReadonlySet<string>>(new Set())
  const [refused, setRefused] = useState<{ ask: BotAsk; why: string } | null>(
    null,
  )
  const open = asks.filter((a) => !answered.has(a.id))
  const shown =
    refused && !open.some((a) => a.id === refused.ask.id)
      ? [refused.ask, ...open]
      : open
  const close = (ask: BotAsk) => {
    setRefused(null)
    setAnswered((was) => new Set(was).add(ask.id))
  }
  return shown.map((ask) => ({
    ask,
    why: refused?.ask.id === ask.id ? refused.why : null,
    onAnswered: (yes) => {
      close(ask)
      if (yes) void until(ask.proposal)
    },
    onRefused: (why) => setRefused({ ask, why }),
    onGive: grants
      ? (value) => give(ask.proposal.id, value, !!ask.proposal.file)
      : null,
    onDismiss: () => close(ask),
  }))
}

/** Answers one ask of the bot called `name`. */
export function useAsk(
  { ask, onAnswered, onRefused, onGive }: OpenAsk,
  name: ThreadView['title'],
) {
  const surface = useSurface()
  const people = usePeople()
  const [value, setValue] = useState('')
  const [sending, setSending] = useState(false)
  // Refused as it stood: no second press gives it.
  const [over, setOver] = useState(false)
  const { kind, rights, asked } = ask.proposal
  const from = useS((s) => s.rows.session.get(asked.sessionId)?.conversation)
  const secret = kind === 'secret'

  const answer = async (option: number) => {
    setSending(true)
    try {
      await surface.bots.needs.answer(ask.sessionId, ask.id, { option })
      onAnswered(option === 0)
    } catch (e) {
      setSending(false)
      if (!(e instanceof Refused))
        return onRefused(
          'We couldn’t reach the service, so your answer may not have been taken. Press it again.',
        )
      setOver(e.reason === 'stale' || e.reason === 'not_open')
      onRefused(
        e.reason === 'stale'
          ? `Not added. Who can talk to ${name} changed after it asked, so this no longer says what you’d be agreeing to. It will ask again if it still needs it.`
          : `Not added. ${whyNotChanged(e)}`,
      )
    }
  }
  // The secret itself is the yes: put on the bot's list, it closes the question.
  const giveIt = async () => {
    if (!onGive || !value) return
    setSending(true)
    const told = await onGive(value)
    if (!told?.failed) {
      setValue('')
      return onAnswered(true)
    }
    setSending(false)
    onRefused(told.text)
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
    over,
    /** Whether a yes can be pressed. */
    ready: !sending && (!secret || (!!value && !!onGive)),
    yesLabel: secret ? 'Give it' : 'Allow',
    yes: () => void (secret ? giveIt() : answer(0)),
    /** The last of its choices. */
    no: () => void answer((ask.options?.length ?? 0) - 1),
  }
}
