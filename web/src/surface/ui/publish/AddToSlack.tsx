import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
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
import { mayContinue, momentOf, saidOfToken, SLACK_APPS } from './slack-words'
import type { UseBotSlack } from './use-bot-slack'

// One height for every moment, with room for Slack's longest no, so the buttons stay where they are.
const BODY = 'min-h-46 px-5 py-4 text-sm'

/** Takes the element a moment is for, to be focused when the dialog comes to it. */
type Hold = (el: HTMLElement | null) => void

/** Gives a published bot its own Slack app (design 033 6.1): a paste, a click in Slack, done. It opens at the moment the app is at. */
export function AddToSlack({
  name,
  org,
  app,
  onClose: closed,
}: {
  name: string
  /** As the organization, and as whose Slack it is. */
  org: { name: string; slack: string }
  app: UseBotSlack
  onClose: () => void
}) {
  const surface = useSurface()
  const { slack } = app
  // What was made is being forgotten, and why it could not be.
  const [restarting, setRestarting] = useState(false)
  const [stuck, setStuck] = useState<string | null>(null)
  const at = momentOf(slack)
  const main = useRef<HTMLElement>(null)
  const hold: Hold = (el) => {
    main.current = el
  }
  // What was focused went with the last moment. The first one is focused by the dialog, as it opens.
  const was = useRef(at)
  useEffect(() => {
    if (was.current === at) return
    was.current = at
    main.current?.focus()
  }, [at])
  const onClose = () => {
    app.stopWaiting()
    closed()
  }
  const { installUrl: link, failure } = slack ?? {}
  const called = slack?.app?.name ?? name
  const close = (label: string, only = false) => (
    <Button
      ref={only ? hold : undefined}
      type="button"
      size="choice"
      variant="ghost"
      onClick={onClose}
    >
      {label}
    </Button>
  )
  const allow = link ? (
    <Button ref={hold} size="choice" onClick={() => app.allow(link)}>
      Allow in {org.name} <ArrowUpRight />
    </Button>
  ) : null
  const startAgain = async () => {
    if (restarting) return
    setRestarting(true)
    setStuck(null)
    const { gone, said } = await app.remove()
    setStuck(gone ? null : said)
    setRestarting(false)
  }

  const moment = () => {
    switch (at) {
      case 'paste':
        return <Paste app={app} hold={hold} onCancel={close('Cancel')} />
      case 'making':
        return (
          <Say
            title={
              <>
                <Spinner /> Making its app…
              </>
            }
            foot={<TaskFoot>{close('Close', true)}</TaskFoot>}
          />
        )
      case 'allow':
        return (
          <Say
            title="One click left."
            foot={
              <TaskFoot>
                {close('Later', !link)}
                {allow}
              </TaskFoot>
            }
            wrong={failure?.message}
          >
            {app.waiting ? (
              <span className="flex items-center gap-2">
                <Spinner /> Waiting for Slack…
              </span>
            ) : null}
          </Say>
        )
      case 'approval':
        return (
          <Say
            title="Waiting for your Slack admin."
            foot={
              <TaskFoot>
                {close('Later', !link)}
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
              <TaskFoot>
                {close('Later')}
                <Button
                  ref={hold}
                  size="choice"
                  aria-disabled={restarting}
                  onClick={() => void startAgain()}
                >
                  {restarting ? <Spinner /> : null} Start again
                </Button>
              </TaskFoot>
            }
            wrong={stuck}
            then={
              <Button
                size="sm"
                variant="outline"
                phone="act"
                onClick={() => surface.openExternal(SLACK_APPS)}
              >
                Your Slack apps <ArrowUpRight />
              </Button>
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
                {close('Close', !url)}
                {url ? (
                  <Button
                    ref={hold}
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

/** A moment that is told: what is so, and what comes of it. `wrong` takes the place of that. `then`: something to do before the foot's. */
function Say({
  title,
  foot,
  wrong,
  then,
  children,
}: {
  title: ReactNode
  foot: ReactNode
  wrong?: string | null
  then?: ReactNode
  children?: ReactNode
}) {
  return (
    <>
      <TaskBody className={cn(BODY, 'wide:justify-center flex flex-col')}>
        <div role="status">
          <p className="flex items-center gap-2 font-medium">{title}</p>
          {wrong || children ? (
            <div
              className={cn(
                'mt-1 text-pretty',
                wrong ? 'text-destructive' : 'text-muted-foreground',
              )}
            >
              {wrong || children}
            </div>
          ) : null}
        </div>
        {then ? <div className="mt-3">{then}</div> : null}
      </TaskBody>
      {foot}
    </>
  )
}

function Paste({
  app,
  hold,
  onCancel,
}: {
  app: UseBotSlack
  hold: Hold
  onCancel: ReactNode
}) {
  const surface = useSurface()
  const { making, notMade, slack } = app
  const id = useId()
  const field = useRef<HTMLInputElement>(null)
  // Here until it is sent or the dialog closes, and nowhere else.
  const [token, setToken] = useState('')
  const wrong = making ? null : saidOfToken({ token, notMade, slack })
  const ready = mayContinue({ token, making, notMade })
  // The button that was pressed is off by now.
  useEffect(() => {
    if (notMade) field.current?.focus()
  }, [notMade])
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
            variant="ghost"
            size="xs"
            phone="act"
            className="-mr-2"
            onClick={() => surface.openExternal(SLACK_APPS)}
          >
            Get one from Slack <ArrowUpRight />
          </Button>
        </div>
        <Input
          ref={(el) => {
            field.current = el
            hold(el)
          }}
          id={id}
          type="password"
          aria-describedby={`${id}-how ${id}-said`}
          aria-invalid={wrong?.onToken ? true : undefined}
          placeholder="xoxe.xoxp-…"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          data-1p-ignore
          data-lpignore="true"
          className="phone:h-11 font-mono"
          value={token}
          readOnly={making}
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
          {wrong?.message ?? 'Used once to make its app, then thrown away.'}
        </p>
      </TaskBody>
      <TaskFoot>
        {onCancel}
        <Button type="submit" size="choice" disabled={!ready}>
          {making ? <Spinner /> : null} Continue
        </Button>
      </TaskFoot>
    </form>
  )
}
