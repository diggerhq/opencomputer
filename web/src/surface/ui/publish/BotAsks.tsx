import { useId, useState } from 'react'
import { TriangleAlert } from 'lucide-react'
import { Refused } from '@opencomputer/sdk/computer'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { useS, useSurface } from '../../hooks'
import type { ThreadView } from '../../store/views'
import { agoInWords } from '../bot-uses'
import { NeedAsk } from '../NeedAsk'
import { SecretField } from '../SecretForm'
import { usePeople, type People } from './people'
import { whyNotChanged } from './publish-form'
import { useAsks, useGrants, type BotAsk, type Told } from './use-grants'

/** What a published bot asks its owner to let it use, above their box (design 031 7). */
export function BotAsks({ bot }: { bot: ThreadView }) {
  const asks = useAsks(bot.id)
  const people = usePeople()
  const { until, give, grants } = useGrants(bot.id)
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
  return shown.map((ask) => (
    <AskCard
      key={ask.id}
      ask={ask}
      name={bot.title}
      people={people}
      why={refused?.ask.id === ask.id ? refused.why : null}
      onAnswered={(yes) => {
        setRefused(null)
        setAnswered((was) => new Set(was).add(ask.id))
        if (yes) void until(ask.proposal)
      }}
      onRefused={(why) => setRefused({ ask, why })}
      onGive={
        grants
          ? (value) => give(ask.proposal.id, value, !!ask.proposal.file)
          : null
      }
      onDismiss={() => {
        setRefused(null)
        setAnswered((was) => new Set(was).add(ask.id))
      }}
    />
  ))
}

function AskCard({
  ask,
  name,
  people,
  why,
  onAnswered,
  onRefused,
  onGive,
  onDismiss,
}: {
  ask: BotAsk
  name: string
  people: People | null
  why: string | null
  onAnswered: (yes: boolean) => void
  onRefused: (why: string) => void
  /** Gives the secret it asks for, or says why not; null until what it can use is read. */
  onGive: ((value: string) => Promise<Told | null>) | null
  onDismiss: () => void
}) {
  const surface = useSurface()
  const field = useId()
  const [value, setValue] = useState('')
  const [sending, setSending] = useState(false)
  // Refused as it stood: no second press gives it.
  const [over, setOver] = useState(false)
  const { kind, label, rights, asked, audience, tools } = ask.proposal
  const reads = kind === 'repository' && rights === 'read'
  const from = useS((s) => s.rows.session.get(asked.sessionId)?.conversation)
  const who = people?.members.find((m) => `user:${m.id}` === from)?.name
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
  const secret = kind === 'secret'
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
  return (
    <section
      aria-label={ask.what}
      className="phone:mx-0 phone:rounded-2xl mx-[max(1rem,calc(50%-22.5rem))] mb-2 rounded-lg border px-4 py-3"
    >
      <div className="text-reading">
        {reads ? (
          <>
            Let {name} read{' '}
            <code className="bg-muted rounded px-1 py-0.5 text-sm">
              {label}
            </code>
            ?
          </>
        ) : tools || kind !== 'connection' ? (
          // A write or a secret in the platform's own words: they say all that a yes gives.
          <NeedAsk need={ask} />
        ) : (
          `Let ${name} act through ${label}?`
        )}
      </div>
      <p
        className={cn(
          'text-muted-foreground text-meta text-pretty',
          tools ? 'mt-2.5' : 'mt-1',
        )}
      >
        It asked {who ? `while talking with ${who}, ` : ''}
        {agoInWords(asked.at)}: “{asked.reason}”. {reads ? 'Read only. ' : ''}
        {secret ? null : (
          <>
            {audience === 'org'
              ? `Everyone who can talk to ${name} gets`
              : `The ${audience.people.length === 1 ? 'person' : `${audience.people.length} people`} who can talk to ${name} ${audience.people.length === 1 ? 'gets' : 'get'}`}{' '}
            answers drawn from it.
          </>
        )}
      </p>
      {why ? (
        <p
          role="alert"
          className="text-destructive text-meta mt-2.5 flex gap-2 text-pretty"
        >
          <TriangleAlert className="mt-0.5 size-3.5 flex-none" />
          {why}
        </p>
      ) : null}
      {secret && !over ? (
        <form
          onSubmit={(e) => {
            e.preventDefault()
            void giveIt()
          }}
        >
          <label htmlFor={field} className="sr-only">
            Value of {label}
          </label>
          <SecretField
            id={field}
            file={!!ask.proposal.file}
            value={value}
            disabled={sending}
            onChange={setValue}
          />
        </form>
      ) : null}
      <div className="mt-3 flex flex-wrap gap-2">
        {over ? (
          <Button size="choice" variant="outline" onClick={onDismiss}>
            OK
          </Button>
        ) : (
          (ask.options ?? []).map((o, i) => (
            <Button
              key={o.label}
              size="choice"
              variant={i === 0 ? 'secondary' : 'outline'}
              disabled={sending || (secret && i === 0 && (!value || !onGive))}
              onClick={() => void (secret && i === 0 ? giveIt() : answer(i))}
            >
              {o.label}
            </Button>
          ))
        )}
      </div>
    </section>
  )
}
