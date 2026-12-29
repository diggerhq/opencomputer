import { useEffect, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { ChevronRight } from 'lucide-react'
import { ApiError } from '@/api/client'
import { TaskBody, TaskFoot, TaskHead } from '@/components/task-dialog'
import { Button } from '@/components/ui/button'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible'
import { Spinner } from '@/components/ui/spinner'
import {
  has,
  isChanged,
  isChosen,
  listed,
  plural,
  toolsKey,
  useReread,
} from './accounts'
import {
  chooseTools,
  takeBackTools,
  type Connection,
  type Connector,
  type Grant,
  type Tool,
  type Tools,
} from './api'
import { changes, marked, type Input, type Piece } from './describe'
import { refusal, toolsMoved } from './refusal'

const BOX =
  'rounded-lg border px-3 py-2.5 text-xs text-pretty whitespace-pre-wrap break-words'

/** Longer than a double click: one that began before the words were there does not say yes to them. */
const UNSEEN_MS = 700

/** Tools whose server describes them differently from what was chosen, one at a time. */
export function ToolChanged({
  connector,
  connection,
  grants,
  inventory,
  onClose,
}: {
  connector: Connector
  connection: Connection
  grants: Grant[]
  inventory: Tools
  onClose: () => void
}) {
  const client = useQueryClient()
  const reread = useReread()
  const { name } = connector
  const changed = inventory.tools.filter(isChanged)
  // The tool as the person was shown it: words that come meanwhile never take its place unasked.
  const [tool, setTool] = useState<Tool | undefined>(changed[0])
  const answer = useMutation({
    mutationFn: ({ tool, use }: { tool: Tool; use: boolean }) =>
      use
        ? chooseTools(connection.id, inventory.revision, [tool.digest])
        : // By what was chosen, which holds however often the server changes the tool.
          takeBackTools(connection.id, [tool.previous?.digest ?? tool.digest]),
    onSuccess: async (now) => {
      client.setQueryData(toolsKey(connection.id), now)
      const next = now.tools.find(isChanged)
      setTool(next)
      if (!next) onClose()
      await reread()
    },
    onError: () => reread(),
  })
  // Opened on a read from before the change, there was nothing to show, and so nothing to take the place of.
  if (!tool && changed[0] && !answer.isPending) setTool(changed[0])
  if (!tool?.previous) return <Nothing name={name} onClose={onClose} />

  const latest = changed.find((t) => t.name === tool.name)
  const moved =
    latest?.digest !== tool.digest ||
    latest.previous?.digest !== tool.previous.digest
  const lookAgain = () => {
    setTool(latest ?? changed[0])
    answer.reset()
  }

  const before = tool.previous.definition.description ?? ''
  const now = tool.definition.description ?? ''
  const pieces = marked(before, now)
  const gone = marked(now, before)
  const spacing =
    before !== now && ![...(pieces ?? []), ...(gone ?? [])].some((p) => p.new)
  const {
    added,
    changed: altered,
    removed,
    rest,
  } = changes(tool.previous.definition, tool.definition)
  const working = inventory.tools.filter(isChosen).length
  const others = [
    ...(has(grants, 'everyone') ? ['everyone else'] : []),
    ...(has(grants, 'bot') ? ['bots'] : []),
  ]
  return (
    <>
      <TaskHead
        title={
          changed.length > 1
            ? `${name} changed ${changed.length} tools`
            : `${name} changed a tool`
        }
      >
        {name} now describes{' '}
        <span className="text-meta font-mono break-all">{tool.name}</span>{' '}
        differently. Agents read this text as instructions, so it’s held until
        you’ve looked.
        {working
          ? ` The other ${plural(working, 'tool')} ${working === 1 ? 'works' : 'work'} as before.`
          : ''}
      </TaskHead>
      <TaskBody className="px-5 py-4">
        {pieces ? null : (
          <p className="text-muted-foreground mb-3 text-xs text-pretty">
            It’s too long to mark what’s different, so read all of it.
          </p>
        )}
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="min-w-0">
            <h3 className="text-muted-foreground mb-1.5 text-xs font-medium">
              What you chose
            </h3>
            <div className={`${BOX} text-muted-foreground`}>
              {before ? (
                <Marked text={before} pieces={gone} as="del" />
              ) : (
                'No description.'
              )}
            </div>
          </div>
          <div className="min-w-0">
            <h3 className="text-muted-foreground mb-1.5 text-xs font-medium">
              Now
            </h3>
            <div className={BOX}>
              {before === now ? (
                now ? (
                  'The same words.'
                ) : (
                  'No description.'
                )
              ) : now ? (
                <Marked text={now} pieces={pieces} as="mark" />
              ) : (
                'No description any more.'
              )}
            </div>
          </div>
        </div>
        {pieces && spacing ? (
          <p className="text-muted-foreground mt-3 text-xs text-pretty">
            The words are the same; only the space between them differs.
          </p>
        ) : null}
        <Inputs
          items={added}
          one="It also takes one new input:"
          many="It also takes new inputs:"
        />
        <Inputs
          items={altered}
          one="One input is described differently:"
          many="Some inputs are described differently:"
        />
        {removed.length ? (
          <p className="text-muted-foreground mt-3 text-xs text-pretty">
            It no longer takes{' '}
            <span className="font-mono">{listed(removed)}</span>.
          </p>
        ) : null}
        {rest.length ? (
          <p className="text-muted-foreground mt-3 text-xs text-pretty">
            Also different: <span className="font-mono">{listed(rest)}</span>.
          </p>
        ) : null}
        <Collapsible className="mt-3">
          <CollapsibleTrigger asChild>
            <Button
              variant="ghost"
              tone="muted"
              size="sm"
              phone="act"
              className="group -ml-2"
            >
              <ChevronRight
                aria-hidden
                className="transition-transform group-data-[state=open]:rotate-90"
              />
              Everything it says now
            </Button>
          </CollapsibleTrigger>
          <CollapsibleContent>
            <pre className="bg-muted/40 mt-1.5 rounded-lg border px-3 py-2.5 font-mono text-xs break-words whitespace-pre-wrap">
              {JSON.stringify(tool.definition, null, 2)}
            </pre>
          </CollapsibleContent>
        </Collapsible>
      </TaskBody>
      <TaskFoot
        note={
          others.length
            ? `Your own threads get it at once. For ${listed(others)} it stays off until you change it there.`
            : undefined
        }
        error={
          answer.isPending
            ? undefined
            : moved
              ? [
                  latest
                    ? `${name} changed this tool again while you were reading.`
                    : `${name}’s tools changed while you were reading.`,
                  answer.error ? 'Nothing was saved.' : '',
                  answer.error && !toolsMoved(answer.error)
                    ? refusal(answer.error)
                    : '',
                ]
                  .filter(Boolean)
                  .join(' ')
              : answer.error
                ? refused(name, answer.error)
                : undefined
        }
      >
        {latest || answer.isPending ? (
          <Button
            size="choice"
            variant="ghost"
            disabled={answer.isPending}
            onClick={() => answer.mutate({ tool, use: false })}
          >
            {answer.isPending && !answer.variables.use ? <Spinner /> : null}
            Keep it off
          </Button>
        ) : null}
        {moved && !answer.isPending ? (
          <Button size="choice" onClick={lookAgain}>
            See what changed
          </Button>
        ) : (
          <UseNew
            key={[tool.name, tool.digest, tool.previous.digest].join(' ')}
            pending={answer.isPending}
            sending={answer.isPending && answer.variables.use}
            onUse={() => answer.mutate({ tool, use: true })}
          />
        )}
      </TaskFoot>
    </>
  )
}

/** Yes to the words on the screen. It stands where another button was, so it waits out a click meant for that. */
function UseNew({
  pending,
  sending,
  onUse,
}: {
  pending: boolean
  sending: boolean
  onUse: () => void
}) {
  const [seen, setSeen] = useState(false)
  useEffect(() => {
    const timer = setTimeout(() => setSeen(true), UNSEEN_MS)
    return () => clearTimeout(timer)
  }, [])
  return (
    <Button size="choice" disabled={!seen || pending} onClick={onUse}>
      {sending ? <Spinner /> : null}
      Use the new one
    </Button>
  )
}

/** Why an answer was not taken, for who has only read one tool. */
function refused(name: string, error: Error) {
  if (toolsMoved(error))
    return `${name}’s tools changed while you were reading. Nothing was saved, so choose again.`
  if (error instanceof ApiError && [404, 409].includes(error.status))
    return `This account at ${name} isn’t connected any more. Nothing was saved.`
  return `Nothing was saved. ${refusal(error)}`
}

/** A description with the words only it has marked: taken out on the earlier side, new on the later one. */
function Marked({
  text,
  pieces,
  as: Mark,
}: {
  text: string
  pieces: Piece[] | null
  as: 'mark' | 'del'
}) {
  return (pieces ?? [{ text, new: false }]).map((piece, i) =>
    piece.new ? (
      <Mark
        key={i}
        className="bg-status-pending/25 text-foreground rounded px-0.5"
      >
        {piece.text}
      </Mark>
    ) : (
      piece.text
    ),
  )
}

function Inputs({
  items,
  one,
  many,
}: {
  items: Input[]
  one: string
  many: string
}) {
  if (!items.length) return null
  return (
    <div className="text-muted-foreground mt-3 text-xs text-pretty">
      <p>{items.length === 1 ? one : many}</p>
      <ul className="mt-1 space-y-1">
        {items.map(({ name, about }) => (
          <li key={name}>
            <span className="text-foreground font-mono break-all">{name}</span>
            {about ? ` · ${about}` : null}
          </li>
        ))}
      </ul>
    </div>
  )
}

function Nothing({ name, onClose }: { name: string; onClose: () => void }) {
  return (
    <>
      <TaskHead title={name}>Its tools are as you chose them.</TaskHead>
      <TaskFoot>
        <Button size="choice" onClick={onClose}>
          Close
        </Button>
      </TaskFoot>
    </>
  )
}
