import { useId } from 'react'
import { TriangleAlert } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import type { ThreadView } from '../../store/views'
import { agoInWords } from '../bot-uses'
import { NeedAsk } from '../NeedAsk'
import { SecretField } from '../SecretForm'
import { useAsk, useOpenAsks, type OpenAsk } from './use-ask'

/** What a published bot asks its owner to let it use, above their box (design 031 7). */
export function BotAsks({ bot }: { bot: ThreadView }) {
  return useOpenAsks(bot.id).map((open) => (
    <AskCard key={open.ask.id} open={open} name={bot.title} />
  ))
}

function AskCard({ open, name }: { open: OpenAsk; name: string }) {
  const field = useId()
  const { ask, why, over } = open
  const { label, kind, asked, audience, tools } = ask.proposal
  const {
    who,
    reads,
    secret,
    value,
    setValue,
    sending,
    ready,
    yesLabel,
    noLabel,
    yes,
    no,
    dismiss,
  } = useAsk(open, name)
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
            yes()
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
          <Button size="choice" variant="outline" onClick={dismiss}>
            OK
          </Button>
        ) : (
          <>
            <Button
              size="choice"
              variant="secondary"
              disabled={!ready}
              onClick={yes}
            >
              {yesLabel}
            </Button>
            <Button
              size="choice"
              variant="outline"
              disabled={sending}
              onClick={no}
            >
              {noLabel}
            </Button>
          </>
        )}
      </div>
    </section>
  )
}
