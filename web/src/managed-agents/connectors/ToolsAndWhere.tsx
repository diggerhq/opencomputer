import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import {
  TaskBody,
  TaskFoot,
  TaskHead,
  TaskPart,
} from '@/components/task-dialog'
import { ClampedText } from '@/components/clamped-text'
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
  UNREAD,
  outcome,
  placesIn,
  usePlaces,
} from './accounts'
import {
  chooseTools,
  startEveryone,
  startMine,
  stop,
  takeBackTools,
  type Connection,
  type Connector,
  type Grant,
  type Tool,
  type Tools,
} from './api'
import { saveAll, stops } from './save'
import { WhereItWorks } from './WhereItWorks'

/** More tools than this scroll in a frame of their own; a server may have a hundred. */
const MANY = 7

type Props = {
  connector: Connector
  connection: Connection
  grants: Grant[]
  /** They are from before: the last read of them failed. */
  unread: boolean
  viewer: Viewer
  onLook: () => void
  onReread: () => void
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
  unread,
  viewer,
  inventory,
  onLook,
  onReread,
  onClose,
}: Props & { inventory: Tools }) {
  const client = useQueryClient()
  const reread = useReread()
  const { name } = connector
  // Nothing chosen yet: this is the last step of adding it, so everything starts ticked.
  // Kept from when it opened, so that a save which stopped halfway is the same step still.
  const [first] = useState(
    () =>
      connection.state !== 'connected' &&
      !inventory.tools.some((t) => isChosen(t) || isChanged(t)),
  )
  // The list as the person was shown it. What the server says meanwhile never takes its place unasked:
  // a save sends this revision and these definitions, and no others.
  const [shown, setShown] = useState(inventory)
  const moved = inventory.revision !== shown.revision
  // By definition, so that a tick is never carried over to words that were not read.
  const [picked, setPicked] = useState<Record<string, boolean>>({})
  // What came while they were choosing. It stays so however often the list moves: only the person ticks it.
  const [fresh, setFresh] = useState<string[]>([])
  const [widen, setWiden] = useState(false)

  const isFresh = (tool: Tool) => fresh.includes(tool.digest) && !isChosen(tool)
  // What waits on the person comes first.
  const rank = (tool: Tool) =>
    isFresh(tool) ? 0 : first || !isChosen(tool) ? 1 : 2
  const tools = [...shown.tools].sort((a, b) => rank(a) - rank(b))
  const ticked = (tool: Tool) =>
    !isChanged(tool) &&
    (picked[tool.digest] ?? (isChosen(tool) || (first && !isFresh(tool))))
  const chosen = tools.filter(ticked)
  const adding = chosen.filter((tool) => !isChosen(tool))
  const dropping = tools.filter((tool) => isChosen(tool) && !ticked(tool))
  const free = tools.filter((tool) => !isChanged(tool))

  const before = placesIn(grants)
  const [places, changePlace] = usePlaces({
    ...before,
    // Its own threads are the usual answer, and the only one ticked for anybody.
    mine: first || before.mine,
  })
  // What everyone has of it is what was chosen when it was given to them.
  const theirs = grants.find((g) => g.scope === 'everyone')?.tools ?? null
  const theyHave = theirs
    ? chosen.filter((tool) => theirs.some((pin) => pin.digest === tool.digest))
        .length
    : 0
  const behind = !!theirs && theyHave < chosen.length
  // A save sends only what the person changed: what everyone has grows when that itself is ticked.
  const mayWiden = behind && viewer.admin && places.everyone
  const widens = mayWiden && widen

  const save = useMutation({
    mutationFn: () => {
      let now = shown
      return saveAll([
        ...stops(grants, places, viewer.org, (grant) =>
          stop(connection.id, grant),
        ),
        ...(dropping.length
          ? [
              {
                what: `${dropping.length === 1 ? 'the tool' : `the ${dropping.length} tools`} you unticked`,
                act: async () => {
                  now = await takeBackTools(
                    connection.id,
                    dropping.map((tool) => tool.digest),
                  )
                  // What came meanwhile was not read: it is asked about like any other change.
                  if (now.revision === shown.revision) setShown(now)
                  client.setQueryData(toolsKey(connection.id), now)
                },
              },
            ]
          : []),
        ...(adding.length
          ? [
              {
                what: `${adding.length === 1 ? 'the tool' : `the ${adding.length} tools`} you ticked`,
                act: async () => {
                  now = await chooseTools(
                    connection.id,
                    shown.revision,
                    adding.map((tool) => tool.digest),
                  )
                  setShown(now)
                  client.setQueryData(toolsKey(connection.id), now)
                },
              },
            ]
          : []),
        ...(places.mine && !before.mine
          ? [
              {
                what: 'all your threads, on',
                act: () => startMine(connection.id),
              },
            ]
          : []),
        ...(places.everyone && (!before.everyone || widens)
          ? [
              {
                what: `everyone at ${viewer.org}, ${before.everyone ? 'with the new tools' : 'on'}`,
                act: () =>
                  startEveryone(
                    connection.id,
                    now.tools.filter(isChosen).map(pinOf),
                  ),
              },
            ]
          : []),
      ])
    },
    onSuccess: async () => {
      await reread()
      onClose()
    },
    // Part of it may be done: what is shown is what is so.
    onError: () => reread(),
  })
  const lookAgain = () => {
    const had = shown.tools.map((tool) => tool.digest)
    const came = inventory.tools
      .map((tool) => tool.digest)
      .filter((digest) => !had.includes(digest))
    setFresh([...fresh, ...came])
    // One that went and came back is new again: what was ticked before is not said of it.
    setPicked(
      Object.fromEntries(
        Object.entries(picked).filter(([digest]) => !came.includes(digest)),
      ),
    )
    setShown(inventory)
    save.reset()
  }

  const same =
    !adding.length &&
    !dropping.length &&
    !widens &&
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
                  tools.length > MANY
                    ? `Scroll to see all ${tools.length}. `
                    : ''
                }${
                  first
                    ? 'Untick what agents shouldn’t use.'
                    : 'Untick one and agents lose it everywhere, from their next use.'
                }`
              : `${name} has no tools for this account.`
          }
        >
          <div
            className={
              tools.length > MANY
                ? 'phone:max-h-[45dvh] mx-2 max-h-80 overflow-y-auto rounded-lg border p-1'
                : undefined
            }
          >
            {tools.map((tool) => (
              <TickRow
                key={tool.name}
                mono
                title={tool.name}
                checked={ticked(tool)}
                disabled={isChanged(tool) || moved || save.isPending}
                onChange={(on) => setPicked({ ...picked, [tool.digest]: on })}
              >
                {isChanged(tool) ? (
                  <span className="text-status-pending">
                    It changed, so it’s held until you look.
                  </span>
                ) : (
                  <>
                    {isFresh(tool) ? (
                      <span className="text-status-pending block">
                        New or changed while you were choosing.
                      </span>
                    ) : null}
                    {tool.definition.description ? (
                      <ClampedText>{tool.definition.description}</ClampedText>
                    ) : null}
                  </>
                )}
              </TickRow>
            ))}
          </div>
          <div className="flex gap-1">
            {free.length > MANY ? (
              <Button
                variant="ghost"
                tone="muted"
                size="sm"
                phone="act"
                disabled={moved || save.isPending}
                onClick={() => {
                  const on = !free.some(ticked)
                  setPicked(Object.fromEntries(free.map((t) => [t.digest, on])))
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
          onChange={changePlace}
          everyoneSays={
            behind && has(grants, 'everyone')
              ? `They have ${theyHave} of these ${chosen.length} tools.${
                  viewer.admin ? '' : ' Only an admin can give them the rest.'
                }`
              : connector.auth === 'none'
                ? 'Their threads too.'
                : undefined
          }
          everyoneMore={
            mayWiden ? (
              <TickRow
                checked={widen}
                disabled={save.isPending}
                onChange={setWiden}
                title={`Give them all ${chosen.length} tools`}
              />
            ) : null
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
        error={[
          save.error?.message ??
            (moved
              ? `${name}’s tools changed while you were choosing. Nothing is added until you’ve seen them.`
              : ''),
          unread ? UNREAD : '',
        ]
          .filter(Boolean)
          .join(' ')}
      >
        <Button
          size="choice"
          variant="ghost"
          disabled={save.isPending}
          onClick={onClose}
        >
          Cancel
        </Button>
        {moved && !save.isPending ? (
          <Button size="choice" onClick={lookAgain}>
            See what changed
          </Button>
        ) : unread && !save.isPending ? (
          <Button size="choice" onClick={onReread}>
            Try again
          </Button>
        ) : (
          <Button
            size="choice"
            disabled={!chosen.length || same || save.isPending}
            onClick={() => save.mutate()}
          >
            {save.isPending ? <Spinner /> : null}
            {first ? `Add ${name}` : 'Save'}
          </Button>
        )}
      </TaskFoot>
    </>
  )
}
