import { useState } from 'react'
import { useMutation } from '@tanstack/react-query'
import { TaskBody, TaskFoot, TaskHead } from '@/components/task-dialog'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import {
  outcome,
  placesIn,
  useReread,
  type Places,
  type Viewer,
} from './accounts'
import { startServiceEveryone, stopService, type Grant } from './api'
import { saveAll, stops } from './save'
import { WhereItWorks } from './WhereItWorks'

/** Where an account at one of OpenComputer's own services works. It has no tools to choose. */
export function ServiceWhere({
  name,
  account,
  connectionId,
  grants,
  viewer,
  onClose,
}: {
  name: string
  account: string
  connectionId: string
  grants: Grant[]
  viewer: Viewer
  onClose: () => void
}) {
  const reread = useReread()
  const [asked, setAsked] = useState<Partial<Places>>({})
  const before = placesIn(grants)
  const places: Places = { ...before, ...asked }
  const same = (['mine', 'everyone', 'threads'] as const).every(
    (p) => places[p] === before[p],
  )
  const save = useMutation({
    mutationFn: () =>
      saveAll([
        ...stops(grants, places, viewer.org, (grant) =>
          stopService(connectionId, grant),
        ),
        ...(places.everyone && !before.everyone
          ? [
              {
                what: `everyone at ${viewer.org}, on`,
                act: () => startServiceEveryone(connectionId),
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
          onChange={setAsked}
          mineLocked={`Turned on in a thread: when one asks for ${name}, answer “In all my threads”.`}
        />
      </TaskBody>
      <TaskFoot
        note={
          <>
            <span className="text-foreground">{says.first}</span> {says.rest}
          </>
        }
        error={save.error?.message}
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
          disabled={same || save.isPending}
          onClick={() => save.mutate()}
        >
          {save.isPending ? <Spinner /> : null}
          Save
        </Button>
      </TaskFoot>
    </>
  )
}
