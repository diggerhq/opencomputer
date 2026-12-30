import { useId } from 'react'
import { SettingsAction } from '@/components/settings'
import { Button } from '@/components/ui/button'
import { agoInWords } from '../bot-uses'
import { NeedAsk } from '../NeedAsk'
import { SecretField } from '../SecretForm'
import { useAsk, type OpenAsk } from './use-ask'

/** What a published bot waits for its owner's yes to use, as the first of the rows of what it can use. */
export function AskRow({ open, name }: { open: OpenAsk; name: string }) {
  const field = useId()
  const { ask, why, onDismiss } = open
  const { label, asked } = ask.proposal
  const {
    who,
    reads,
    secret,
    value,
    setValue,
    sending,
    over,
    ready,
    yes,
    answer,
  } = useAsk(open, name)
  const no = (ask.options?.length ?? 0) - 1
  return (
    <div
      data-ask
      role="group"
      aria-label={ask.what}
      className="bg-status-pending-bg dark:bg-status-pending/15 phone:grid-cols-1 grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-4 gap-y-2 px-5 py-3 text-sm first:rounded-t-[calc(var(--radius-lg)-1px)] last:rounded-b-[calc(var(--radius-lg)-1px)]"
    >
      <div className="min-w-0">
        {/* More than a read: the platform's own words say all that a yes gives. */}
        <div className="text-pretty break-words">
          {reads ? (
            <>
              Wants to read <span className="font-medium">{label}</span>
            </>
          ) : (
            <NeedAsk need={ask} />
          )}
        </div>
        <p className="text-muted-foreground text-meta mt-1 text-pretty">
          {who ? `Talking with ${who} ` : 'Asked '}
          {agoInWords(asked.at)}: “{asked.reason}”
        </p>
        {secret && !over ? (
          <form
            className="max-w-80"
            onSubmit={(e) => {
              e.preventDefault()
              if (ready) yes()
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
        {why ? (
          <p
            role="alert"
            className="text-destructive text-meta mt-2 text-pretty"
          >
            {why}
          </p>
        ) : null}
      </div>
      <div className="flex items-center gap-2">
        {over ? (
          <SettingsAction onClick={onDismiss}>OK</SettingsAction>
        ) : (
          <>
            <Button size="sm" variant="outline" disabled={!ready} onClick={yes}>
              {secret ? 'Give it' : 'Allow'}
            </Button>
            {no > 0 ? (
              <SettingsAction disabled={sending} onClick={() => answer(no)}>
                No
              </SettingsAction>
            ) : null}
          </>
        )}
      </div>
    </div>
  )
}
