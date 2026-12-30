import { useId, useState } from 'react'
import { ArrowUpRight } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Spinner } from '@/components/ui/spinner'
import { SlackMark } from '@/components/slack-mark'
import {
  TaskBody,
  TaskDialog,
  TaskFoot,
  TaskHead,
} from '@/components/task-dialog'
import { StepNote, TaskStep } from '@/components/task-step'
import { cn } from '@/lib/utils'
import { useSurface } from '../../hooks'
import { SLACK_APPS, YOURS_IN_SLACK } from './slack-words'
import type { UseBotSlack } from './use-bot-slack'

/** Gives a published bot its own Slack app: one paste, and one click in Slack. */
export function AddToSlack({
  name,
  org,
  app,
  onClose,
}: {
  name: string
  /** As the organization, and as whose Slack it is. */
  org: { name: string; slack: string }
  app: UseBotSlack
  onClose: () => void
}) {
  const surface = useSurface()
  const { slack, making, notMade } = app
  const said = useId()
  // Here until it is sent or the dialog closes, and nowhere else.
  const [token, setToken] = useState('')
  const link = slack?.state.startsWith('awaiting')
    ? slack.installUrl
    : undefined
  const busy = making || slack?.state === 'creating'
  const wrong = notMade?.onToken ? notMade.message : null
  return (
    <TaskDialog narrow open onOpenChange={(open) => !open && onClose()}>
      <TaskHead
        title={
          <span className="flex items-center gap-2">
            <SlackMark className="size-4 flex-none" />
            <span className="min-w-0">Add {name} to Slack</span>
          </span>
        }
      >
        {name} gets its own app in {org.slack}, under its own name. One paste
        and one click.
      </TaskHead>
      <form
        className="contents"
        onSubmit={(e) => {
          e.preventDefault()
          if (token.trim() && !busy && !link) void app.make(token.trim())
        }}
      >
        <TaskBody>
          <ol className="space-y-5 px-5 py-4">
            {link ? (
              <TaskStep n={1} done title="The app is made" />
            ) : (
              <TaskStep n={1} title="Paste a token from Slack">
                <StepNote>
                  On Slack’s page, press Generate Token next to {org.name} and
                  copy the access token.
                </StepNote>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  phone="act"
                  className="mt-2"
                  onClick={() => surface.openExternal(SLACK_APPS)}
                >
                  Open Slack’s page <ArrowUpRight />
                </Button>
                <Input
                  type="password"
                  aria-label="Access token"
                  aria-describedby={said}
                  aria-invalid={wrong ? true : undefined}
                  placeholder="xoxe.xoxp-…"
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  data-1p-ignore
                  data-lpignore="true"
                  className="phone:h-11 mt-2.5 font-mono"
                  value={token}
                  disabled={busy}
                  onChange={(e) => setToken(e.target.value)}
                />
                <p
                  id={said}
                  role={wrong ? 'alert' : undefined}
                  className={cn(
                    'mt-1.5 text-xs text-pretty',
                    wrong ? 'text-destructive' : 'text-muted-foreground',
                  )}
                >
                  {wrong ??
                    'We use it once to make the app, then throw it away.'}
                </p>
              </TaskStep>
            )}
            <TaskStep n={2} title="Allow it in Slack">
              {link ? (
                <>
                  <StepNote>
                    Slack shows what {name} may do and asks you to allow it. If
                    it says an admin has to approve the app, ask one, then come
                    back and press Allow again.
                  </StepNote>
                  {slack?.failure ? (
                    <p
                      role="alert"
                      className="text-destructive mt-1.5 text-xs text-pretty"
                    >
                      {slack.failure.message}
                    </p>
                  ) : null}
                  <Button
                    type="button"
                    size="choice"
                    className="mt-2.5"
                    onClick={() => app.allow(link)}
                  >
                    Allow in Slack <ArrowUpRight />
                  </Button>
                </>
              ) : (
                <StepNote>One click, on a link we give you next.</StepNote>
              )}
            </TaskStep>
          </ol>
          <p className="text-muted-foreground px-5 pb-4 text-xs text-pretty">
            {YOURS_IN_SLACK}
          </p>
        </TaskBody>
        <TaskFoot
          error={notMade && !notMade.onToken ? notMade.message : undefined}
        >
          <Button type="button" size="choice" variant="ghost" onClick={onClose}>
            {link ? 'Later' : 'Cancel'}
          </Button>
          {link ? null : (
            <Button
              type="submit"
              size="choice"
              disabled={busy || !token.trim()}
            >
              {busy ? <Spinner /> : null} Make the app
            </Button>
          )}
        </TaskFoot>
      </form>
    </TaskDialog>
  )
}
