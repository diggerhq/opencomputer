import type { ReactNode } from 'react'
import { Building2, MessageSquare, User, Users } from 'lucide-react'
import { TaskPart } from '@/components/task-dialog'
import { TickRow } from '@/components/tick-row'
import { count, has, plural, type Places, type Viewer } from './accounts'
import type { Grant } from './api'

export function WhereItWorks({
  about,
  viewer,
  grants,
  places,
  onChange,
  mineLocked,
  everyoneSays = 'Their threads too, through your account.',
  everyoneMore,
}: {
  about: ReactNode
  viewer: Viewer
  grants: Grant[]
  places: Places
  /** The one place that was ticked or unticked. */
  onChange: (place: keyof Places, on: boolean) => void
  /** Why "All my threads" cannot be ticked here. */
  mineLocked?: string
  everyoneSays?: string
  /** What else can be chosen for everyone, under their row. */
  everyoneMore?: ReactNode
}) {
  const threads = count(grants, 'session')
  const bots = count(grants, 'bot')
  // Who is no admin can still take back what is on.
  const mayEveryone = viewer.admin || has(grants, 'everyone')
  return (
    <TaskPart title="Where it works" about={about}>
      <TickRow
        checked={places.mine}
        disabled={!!mineLocked && !places.mine}
        onChange={(on) => onChange('mine', on)}
        icon={<User aria-hidden />}
        title="All my threads"
      >
        {mineLocked && !places.mine
          ? mineLocked
          : 'Every thread and private bot of yours, from now on.'}
      </TickRow>
      {viewer.alone && !has(grants, 'everyone') ? null : (
        <TickRow
          checked={places.everyone}
          disabled={!mayEveryone}
          onChange={(on) => onChange('everyone', on)}
          icon={<Building2 aria-hidden />}
          title={`Everyone at ${viewer.org}`}
        >
          {mayEveryone
            ? everyoneSays
            : viewer.roleUnread
              ? 'Only an admin can turn this on, and whether you are one can’t be read right now.'
              : 'Their threads too. Only an admin can turn this on.'}
        </TickRow>
      )}
      {everyoneMore ? <div className="pl-7">{everyoneMore}</div> : null}
      {threads ? (
        <TickRow
          checked={places.threads}
          onChange={(on) => onChange('threads', on)}
          icon={<MessageSquare aria-hidden />}
          title={plural(threads, 'single thread')}
        >
          Where you answered “Only here”. Untick to stop it there.
        </TickRow>
      ) : null}
      {bots ? (
        <TickRow
          checked
          disabled
          onChange={() => {}}
          icon={<Users aria-hidden />}
          title={plural(bots, 'published bot')}
        >
          Changed on the bot’s own page.
        </TickRow>
      ) : null}
    </TaskPart>
  )
}
