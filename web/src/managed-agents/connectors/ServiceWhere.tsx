import { useMutation } from '@tanstack/react-query'
import { TaskBody, TaskFoot, TaskHead } from '@/components/task-dialog'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import {
  outcome,
  placesIn,
  UNREAD,
  useLastRead,
  usePlaces,
  useReread,
  type Viewer,
} from './accounts'
import { startEveryone, startMine, stop, type Grant } from './api'
import { saveAll, stops } from './save'
import { WhereItWorks } from './WhereItWorks'

/** Where an account at one of OpenComputer's own services works. It has no tools to choose. */
export function ServiceWhere({
  name,
  account,
  connectionId,
  grants: read,
  viewer,
  onReread,
  onClose,
}: {
  name: string
  account: string
  connectionId: string
  /** Null when that could not be read. */
  grants: Grant[] | null
  viewer: Viewer
  onReread: () => void
  onClose: () => void
}) {
  const reread = useReread()
  const grants = useLastRead(read) ?? []
  const before = placesIn(grants)
  const [places, changePlace] = usePlaces(before)
  const same = (['mine', 'everyone', 'threads'] as const).every(
    (p) => places[p] === before[p],
  )
  const save = useMutation({
    mutationFn: () =>
      saveAll([
        ...stops(grants, places, viewer.org, (grant) =>
          stop(connectionId, grant),
        ),
        ...(places.mine && !before.mine
          ? [
              {
                what: 'all your threads, on',
                act: () => startMine(connectionId),
              },
            ]
          : []),
        ...(places.everyone && !before.everyone
          ? [
              {
                what: `everyone at ${viewer.org}, on`,
                act: () => startEveryone(connectionId),
              },
            ]
          : []),
      ]),
    onSuccess: async () => {
      await reread()
      onClose()
    },
    onError: () => reread(),
  })
  const says = outcome(places, grants, viewer.org)
  return (
    <>
      <TaskHead title={name}>Signed in as {account}.</TaskHead>
      <TaskBody>
        <WhereItWorks
          about={`Wherever you tick, agents act as you in ${name}.`}
          viewer={viewer}
          grants={grants}
          places={places}
          onChange={changePlace}
        />
      </TaskBody>
      <TaskFoot
        note={
          <>
            <span className="text-foreground">{says.first}</span> {says.rest}
          </>
        }
        error={[save.error?.message, read ? '' : UNREAD]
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
        {read || save.isPending ? (
          <Button
            size="choice"
            disabled={same || save.isPending}
            onClick={() => save.mutate()}
          >
            {save.isPending ? <Spinner /> : null}
            Save
          </Button>
        ) : (
          <Button size="choice" onClick={onReread}>
            Try again
          </Button>
        )}
      </TaskFoot>
    </>
  )
}
