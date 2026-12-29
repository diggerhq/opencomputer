import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { ApiError } from '@/api/client'
import {
  TaskBody,
  TaskFoot,
  TaskHead,
  TaskPart,
} from '@/components/task-dialog'
import { TickRow } from '@/components/tick-row'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { Spinner } from '@/components/ui/spinner'
import {
  has,
  isChanged,
  isChosen,
  pinOf,
  toolsKey,
  useReread,
  useTools,
  type Viewer,
  outcome,
  placesIn,
  type Places,
} from './accounts'
import {
  chooseTools,
  startEveryone,
  startMine,
  stop,
  type Connection,
  type Connector,
  type Grant,
  type Tools,
} from './api'
import { WhereItWorks } from './WhereItWorks'

/** So many tools are shown at first; a server may have a hundred. */
const FIRST = 7

type Props = {
  connector: Connector
  connection: Connection
  grants: Grant[]
  viewer: Viewer
  onLook: () => void
  onClose: () => void
}

/** Which of its tools agents may use, and where: the last step of adding one, and where it is changed later. */
export function ToolsAndWhere(props: Props) {
  const { connector, connection, onClose } = props
  const tools = useTools(connection.id)
  if (tools.data) return <Choose {...props} inventory={tools.data} />
  return (
    <>
      <TaskHead title={connector.name}>{signedIn(connection)}</TaskHead>
      <TaskBody className="px-5 py-4">
        {tools.isError ? (
          <p role="alert" className="text-sm text-pretty">
            {connector.name} didn’t list its tools. {tools.error.message}
          </p>
        ) : (
          <div role="status" aria-label="Reading its tools">
            {[40, 56, 48, 64].map((width) => (
              <div key={width} className="flex items-center gap-3 py-2">
                <Skeleton className="size-4" />
                <Skeleton className="h-4" style={{ width: `${width}%` }} />
              </div>
            ))}
          </div>
        )}
      </TaskBody>
      <TaskFoot>
        <Button size="choice" variant="ghost" onClick={onClose}>
          Close
        </Button>
        {tools.isError ? (
          <Button
            size="choice"
            disabled={tools.isFetching}
            onClick={() => void tools.refetch()}
          >
            Try again
          </Button>
        ) : null}
      </TaskFoot>
    </>
  )
}

const signedIn = (connection: Connection) =>
  connection.account ? `Signed in as ${connection.account.name}.` : ''

function Choose({
  connector,
  connection,
  grants,
  viewer,
  inventory,
  onLook,
  onClose,
}: Props & { inventory: Tools }) {
  const client = useQueryClient()
  const reread = useReread()
  const { name } = connector
  // Nothing chosen yet: this is the last step of adding it, so everything starts ticked.
  // Kept from when it opened, so that a save which stopped halfway is the same step still.
  const [first] = useState(
    () => !inventory.tools.some((t) => isChosen(t) || isChanged(t)),
  )
  const [picked, setPicked] = useState<Record<string, boolean>>({})
  const [all, setAll] = useState(false)
  const [asked, setAsked] = useState<Partial<Places>>({})

  const tools = first
    ? inventory.tools
    : // What waits on the person comes first.
      [...inventory.tools].sort(
        (a, b) => Number(isChosen(a)) - Number(isChosen(b)),
      )
  const ticked = (tool: (typeof tools)[number]) =>
    isChosen(tool) || (!isChanged(tool) && (picked[tool.name] ?? first))
  const chosen = tools.filter(ticked)
  const adding = chosen.filter((tool) => !isChosen(tool))
  const free = tools.filter((tool) => !isChosen(tool) && !isChanged(tool))
  const rest = tools.length - FIRST

  const before = placesIn(grants)
  const places: Places = {
    ...before,
    // Its own threads are the usual answer, and the only one ticked for anybody.
    mine: first ? true : before.mine,
    ...asked,
  }
  // What everyone has of it is what was chosen when it was given to them.
  const theirs = grants.find((g) => g.scope === 'everyone')?.tools ?? null
  const theyHave = theirs
    ? chosen.filter((tool) => theirs.some((pin) => pin.digest === tool.digest))
        .length
    : 0
  const behind = !!theirs && theyHave < chosen.length

  const save = useMutation({
    mutationFn: async () => {
      let now = inventory
      if (adding.length) {
        now = await chooseTools(
          connection.id,
          inventory.revision,
          adding.map((tool) => tool.digest),
        )
        client.setQueryData(toolsKey(connection.id), now)
      }
      if (places.mine && !before.mine) await startMine(connection.id)
      if (
        places.everyone &&
        (!before.everyone || (behind && viewer.mayBeAdmin))
      )
        await startEveryone(
          connection.id,
          now.tools.filter(isChosen).map(pinOf),
        )
      const ended = grants.filter(
        (g) =>
          (g.scope === 'user' && !places.mine) ||
          (g.scope === 'everyone' && !places.everyone) ||
          (g.scope === 'session' && !places.threads),
      )
      for (const grant of ended) await stop(connection.id, grant)
    },
    onSuccess: async () => {
      await reread()
      onClose()
    },
    // Part of it may be done: what is shown is what is so.
    onError: () => reread(),
  })
  const moved =
    save.error instanceof ApiError && save.error.type === 'revision_moved'

  const same =
    !adding.length &&
    !(behind && places.everyone && viewer.mayBeAdmin) &&
    (['mine', 'everyone', 'threads'] as const).every(
      (p) => places[p] === before[p],
    )
  const says = outcome(places, grants, viewer.org)
  const who = signedIn(connection)

  return (
    <>
      <TaskHead title={name}>
        {first
          ? `${who} Two things to choose, then it’s added.`.trim()
          : who || 'Its tools, and where they work.'}
      </TaskHead>
      <TaskBody>
        <TaskPart
          title="Its tools"
          aside={
            tools.length ? `${chosen.length} of ${tools.length} ticked` : null
          }
          about={
            tools.length
              ? `${name} wrote these descriptions, and agents read them. ${
                  first
                    ? 'Untick what agents shouldn’t use.'
                    : 'A tool once chosen stays; to take one back, remove the account and connect it again.'
                }`
              : `${name} has no tools for this account.`
          }
        >
          {(all ? tools : tools.slice(0, FIRST)).map((tool) => (
            <TickRow
              key={tool.name}
              mono
              title={tool.name}
              checked={ticked(tool)}
              disabled={isChosen(tool) || isChanged(tool) || save.isPending}
              onChange={(on) => setPicked({ ...picked, [tool.name]: on })}
            >
              {isChanged(tool) ? (
                <span className="text-status-pending">
                  It changed, so it’s held until you look.
                </span>
              ) : (
                <span className="line-clamp-3">
                  {tool.definition.description}
                </span>
              )}
            </TickRow>
          ))}
          <div className="flex gap-1">
            {rest > 0 && !all ? (
              <Button
                variant="ghost"
                tone="muted"
                size="sm"
                phone="act"
                onClick={() => setAll(true)}
              >
                Show {rest} more
              </Button>
            ) : null}
            {free.length > FIRST ? (
              <Button
                variant="ghost"
                tone="muted"
                size="sm"
                phone="act"
                disabled={save.isPending}
                onClick={() => {
                  const on = !free.some(ticked)
                  setPicked(Object.fromEntries(free.map((t) => [t.name, on])))
                }}
              >
                {free.some(ticked) ? 'Untick all' : 'Tick all'}
              </Button>
            ) : null}
            {tools.some(isChanged) ? (
              <Button
                variant="ghost"
                tone="muted"
                size="sm"
                phone="act"
                onClick={onLook}
              >
                Look at what changed
              </Button>
            ) : null}
          </div>
        </TaskPart>
        <WhereItWorks
          about={
            connector.auth === 'none'
              ? 'You can change this later on this page.'
              : `Wherever you tick, agents act as you in ${name}. You can change this later on this page.`
          }
          viewer={viewer}
          grants={grants}
          places={places}
          onChange={setAsked}
          everyoneSays={
            behind && has(grants, 'everyone')
              ? `They have ${theyHave} of these ${chosen.length} tools. ${
                  viewer.mayBeAdmin
                    ? `Saving gives them all ${chosen.length}.`
                    : 'Only an admin can give them the rest.'
                }`
              : connector.auth === 'none'
                ? 'Their threads too.'
                : undefined
          }
        />
      </TaskBody>
      <TaskFoot
        note={
          chosen.length ? (
            <>
              <span className="text-foreground">{says.first}</span> {says.rest}
            </>
          ) : tools.length ? (
            'Tick at least one tool.'
          ) : null
        }
        error={
          moved
            ? `${name} changed its tools while you were choosing. Look through them again.`
            : save.error?.message
        }
      >
        <Button
          size="choice"
          variant="ghost"
          disabled={save.isPending}
          onClick={onClose}
        >
          Cancel
        </Button>
        <Button
          size="choice"
          disabled={!chosen.length || same || save.isPending}
          onClick={() => save.mutate()}
        >
          {save.isPending ? <Spinner /> : null}
          {first ? `Add ${name}` : 'Save'}
        </Button>
      </TaskFoot>
    </>
  )
}
