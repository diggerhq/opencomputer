import { useId, useState, type ReactNode } from 'react'
import { ArrowUpRight } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Spinner } from '@/components/ui/spinner'
import { SlackMark } from '@/components/slack-mark'
import {
  TaskBody,
  TaskDialog,
  TaskFoot,
  TaskHead,
} from '@/components/task-dialog'
import { cn } from '@/lib/utils'
import { useSurface } from '../../hooks'
import { momentOf, SLACK_APPS, wrongToken } from './slack-words'
import type { UseBotSlack } from './use-bot-slack'

// One height for every moment, so the buttons stay where they are.
const BODY = 'min-h-34 px-5 py-4 text-sm'

/** Gives a published bot its own Slack app (design 033 6.1): a paste, a click in Slack, done. It opens at the moment the app is at. */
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
  const { slack } = app
  const [pressed, setPressed] = useState(false)
  // Why what was made could not be forgotten.
  const [stuck, setStuck] = useState<string | null>(null)
  const { installUrl: link, failure } = slack ?? {}
  const called = slack?.app?.name ?? name
  const close = (label: string) => (
    <Button type="button" size="choice" variant="ghost" onClick={onClose}>
      {label}
    </Button>
  )
  const allow = link ? (
    <Button
      size="choice"
      onClick={() => {
        setPressed(true)
        app.allow(link)
      }}
    >
      Allow in {org.name} <ArrowUpRight />
    </Button>
  ) : null
  const waiting = pressed ? (
    <span className="flex items-center gap-2">
      <Spinner /> Waiting for Slack…
    </span>
  ) : null

  const moment = () => {
    switch (momentOf(slack)) {
      case 'paste':
        return <Paste app={app} onCancel={close('Cancel')} />
      case 'making':
        return (
          <Say
            title={
              <>
                <Spinner /> Making its app…
              </>
            }
            foot={<TaskFoot>{close('Close')}</TaskFoot>}
          />
        )
      case 'allow':
        return (
          <Say
            title="One click left."
            foot={
              <TaskFoot error={failure?.message}>
                {close('Later')}
                {allow}
              </TaskFoot>
            }
          >
            {failure ? null : waiting}
          </Say>
        )
      case 'approval':
        return (
          <Say
            title="Waiting for your Slack admin."
            foot={
              <TaskFoot>
                {close('Later')}
                {allow}
              </TaskFoot>
            }
          >
            Once they approve {called}, allow it here.
          </Say>
        )
      case 'unknown':
        return (
          <Say
            title="We didn’t hear back from Slack."
            foot={
              <TaskFoot error={stuck}>
                <Button
                  size="choice"
                  variant="ghost"
                  onClick={() => surface.openExternal(SLACK_APPS)}
                >
                  Your Slack apps <ArrowUpRight />
                </Button>
                <Button
                  size="choice"
                  onClick={() => {
                    setStuck(null)
                    void app
                      .remove()
                      .then(({ gone, said }) => setStuck(gone ? null : said))
                  }}
                >
                  Start again
                </Button>
              </TaskFoot>
            }
          >
            If {name} is among your Slack apps, delete it there. Then start
            again.
          </Say>
        )
      case 'done': {
        const url = slack?.app?.url
        return (
          <Say
            title={`@${called} is in ${org.slack}.`}
            foot={
              <TaskFoot>
                {close('Close')}
                {url ? (
                  <Button
                    size="choice"
                    onClick={() => surface.openExternal(url)}
                  >
                    Open in Slack <ArrowUpRight />
                  </Button>
                ) : null}
              </TaskFoot>
            }
          >
            Mention it in a channel, or message it.
          </Say>
        )
      }
    }
  }

  return (
    <TaskDialog narrow open onOpenChange={(open) => !open && onClose()}>
      <TaskHead
        title={
          <span className="flex items-center gap-2">
            <SlackMark className="size-4 flex-none" />
            <span className="min-w-0 truncate">Add {name} to Slack</span>
          </span>
        }
      />
      {moment()}
    </TaskDialog>
  )
}

/** A moment that is told: what is so, and what comes of it. */
function Say({
  title,
  foot,
  children,
}: {
  title: ReactNode
  foot: ReactNode
  children?: ReactNode
}) {
  return (
    <>
      <TaskBody className={cn(BODY, 'wide:justify-center flex flex-col')}>
        <div role="status">
          <p className="flex items-center gap-2 font-medium">{title}</p>
          {children ? (
            <div className="text-muted-foreground mt-1 text-pretty">
              {children}
            </div>
          ) : null}
        </div>
      </TaskBody>
      {foot}
    </>
  )
}

function Paste({ app, onCancel }: { app: UseBotSlack; onCancel: ReactNode }) {
  const surface = useSurface()
  const { making, notMade } = app
  const id = useId()
  // Here until it is sent or the dialog closes, and nowhere else.
  const [token, setToken] = useState('')
  const wrong = wrongToken(token) ?? (notMade?.onToken ? notMade.message : null)
  const ready = !making && !!token.trim() && !wrongToken(token)
  return (
    <form
      className="contents"
      onSubmit={(e) => {
        e.preventDefault()
        if (ready) void app.make(token.trim())
      }}
    >
      <TaskBody className={BODY}>
        <div className="mb-1.5 flex items-center justify-between gap-3">
          <Label htmlFor={id}>App configuration token</Label>
          <Button
            type="button"
            variant="link"
            size="xs"
            onClick={() => surface.openExternal(SLACK_APPS)}
          >
            Get one from Slack <ArrowUpRight />
          </Button>
        </div>
        <Input
          id={id}
          type="password"
          aria-describedby={`${id}-how ${id}-said`}
          aria-invalid={wrong ? true : undefined}
          placeholder="xoxe.xoxp-…"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          data-1p-ignore
          data-lpignore="true"
          className="phone:h-11 font-mono"
          value={token}
          disabled={making}
          onChange={(e) => {
            app.forget()
            setToken(e.target.value)
          }}
        />
        <p id={`${id}-how`} className="text-muted-foreground mt-2 text-xs">
          Generate Token, pick your workspace, copy the Access Token.
        </p>
        <p
          id={`${id}-said`}
          role={wrong ? 'alert' : undefined}
          className={cn(
            'mt-1 text-xs text-pretty',
            wrong ? 'text-destructive' : 'text-muted-foreground',
          )}
        >
          {wrong ?? 'Used once to make its app, then thrown away.'}
        </p>
      </TaskBody>
      <TaskFoot
        error={notMade && !notMade.onToken ? notMade.message : undefined}
      >
        {onCancel}
        <Button type="submit" size="choice" disabled={!ready}>
          {making ? <Spinner /> : null} Continue
        </Button>
      </TaskFoot>
    </form>
  )
}
