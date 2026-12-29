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
  type Tools,
} from './api'
import { changes, marked, type Input, type Piece } from './describe'

const BOX =
  'rounded-lg border px-3 py-2.5 text-xs text-pretty whitespace-pre-wrap break-words'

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
  const tool = changed[0]
  const answer = useMutation({
    mutationFn: ({ digest, use }: { digest: string; use: boolean }) =>
      use
        ? chooseTools(connection.id, inventory.revision, [digest])
        : takeBackTools(connection.id, [digest]),
    onSuccess: async (now) => {
      client.setQueryData(toolsKey(connection.id), now)
      if (!now.tools.some(isChanged)) onClose()
      await reread()
    },
    onError: () => reread(),
  })
  if (!tool?.previous) return <Nothing name={name} onClose={onClose} />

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
  const moved =
    answer.error instanceof ApiError && answer.error.type === 'revision_moved'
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
          moved
            ? `${name} changed again while you were reading. This is what it says now.`
            : answer.error?.message
        }
      >
        <Button
          size="choice"
          variant="ghost"
          disabled={answer.isPending}
          onClick={() => {
            answer.mutate({ digest: tool.digest, use: false })
          }}
        >
          {answer.isPending && !answer.variables.use ? <Spinner /> : null}
          Keep it off
        </Button>
        <Button
          size="choice"
          disabled={answer.isPending}
          onClick={() => answer.mutate({ digest: tool.digest, use: true })}
        >
          {answer.isPending && answer.variables.use ? <Spinner /> : null}
          Use the new one
        </Button>
      </TaskFoot>
    </>
  )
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
