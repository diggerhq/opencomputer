import type { ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { ScheduleRow } from '@opencomputer/sdk/computer'
import { Button } from '@/components/ui/button'
import { Pressable } from '@/components/ui/pressable'
import { cn } from '@/lib/utils'
import { useLast, usePull, useS, useScheduled, useSurface } from '../hooks'
import { useIsPhone } from '../phone/context'
import { atOnce } from '../phone/nav'
import { broken, moment, nextInWords, whenInWords } from '../store/schedule-words'
import { threadView } from '../store/views'
import { readAutomations, type Automation } from './automations'
import { ASK, LIST } from './home-row'
import { I } from './icons'
import { TitleMk } from './Mark'
import { IN, MEASURE } from './pane-classes'
import { usePress } from './press'
import { NEW_SCHEDULE, startWith } from './start-thread'

// Said in a thread, never a form: each is put in the box of a new thread, to edit and send.
const EXAMPLES = [
  'Every weekday at 9, check our competitors’ pricing pages. Only tell me if something changed.',
  'Every Monday at 8, summarize what was merged last week.',
  'Every hour until Friday, check that our status page is green. Tell me when it isn’t.',
  'Tomorrow at 10, remind me to follow up on the proposal.',
]
const OURS = [...EXAMPLES, NEW_SCHEDULE]

// Scheduled (design 027 4.3): every schedule the person owns, the ones to look at first, then the
// code-defined ones of the organization's agent projects. A row is a schedule and opens its thread there.
export function Scheduled() {
  const surface = useSurface()
  const phone = useIsPhone()
  const mine = useScheduled()
  const synced = useS((s) => s.synced)
  // Only the dashboard's own host serves the projects' reads.
  const { data: automations = [] } = useQuery({
    queryKey: ['scheduled-automations', surface.host.principal.org],
    queryFn: readAutomations,
    enabled: surface.host.platform === 'web',
    staleTime: 60_000,
    retry: false,
  })
  const start = (text: string) => startWith(surface, text, OURS, phone ? atOnce : undefined)
  return (
    <div className={cn(IN, 'animate-in fade-in-0 duration-200 phone:animate-none')} data-pane="scheduled">
      <div className={cn(!phone && MEASURE, 'flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto pt-[max(8vh,2rem)] pb-6 phone:pt-1 phone:pb-[max(1.5rem,env(safe-area-inset-bottom))]')}>
        <div className="flex items-center justify-between gap-3 px-3.5">
          <h2 className="text-muted-foreground text-meta font-medium">
            Scheduled
            {mine.length > 0 && <span className="text-muted-foreground/60 ml-1.5 tabular-nums">{mine.length}</span>}
          </h2>
          <Button variant="outline" size={phone ? 'default' : 'sm'} onClick={() => start(NEW_SCHEDULE)}>
            {I.plus}New schedule
          </Button>
        </div>
        {synced && !mine.length && (
          <>
            <p className="mt-1 px-3.5 text-sm">Have a thread do something later, or again and again. Say what and when:</p>
            <div className="mb-4 flex flex-col gap-2 phone:px-3.5">
              {EXAMPLES.map((text) => (
                <Pressable key={text} className={ASK} onClick={() => start(text)}>
                  {text}
                </Pressable>
              ))}
            </div>
          </>
        )}
        {mine.length + automations.length > 0 && (
          <div className={LIST}>
            {mine.map((s) => (
              <Mine key={s.id} s={s} />
            ))}
            {automations.map((a) => (
              <Theirs key={a.id} a={a} />
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

const ROW = 'hover:bg-row-hover flex items-center gap-3 px-3.5 py-2.5'
const OPEN = 'focus-visible:focus-ring flex min-w-0 flex-1 items-center gap-2.5 rounded-sm text-left outline-none phone:flex-wrap phone:gap-y-0'

function Line(props: { does: string; where: string; next: string; last: string | null; dim?: boolean; bad?: boolean; stopped?: boolean; unread?: boolean }): ReactNode {
  return (
    <>
      <TitleMk mark={props.bad ? 'failed' : null} small />
      <span className="min-w-0 flex-1">
        <span className={cn('block truncate text-sm font-medium', props.dim && 'text-muted-foreground')}>{props.does}</span>
        <span className="text-muted-foreground block truncate text-meta">{props.where}</span>
      </span>
      <span className="w-44 flex-none text-right phone:flex phone:w-full phone:gap-1.5 phone:pl-[1.0625rem] phone:text-left">
        <span className={cn('block truncate text-sm phone:flex-none phone:text-meta', props.stopped && props.bad ? 'text-status-error' : props.dim && 'text-muted-foreground')}>{props.next}</span>
        <span className={cn('text-muted-foreground block truncate text-meta', props.unread && 'text-foreground font-medium')}>{props.last ? `Last: ${props.last}` : '\u00a0'}</span>
      </span>
    </>
  )
}

function Mine({ s }: { s: ScheduleRow }) {
  const surface = useSurface()
  const phone = useIsPhone()
  const press = usePress()
  const title = useS((st) => st.rows.session.get(s.sessionId)?.title || 'New thread')
  // What it last reported is new to the person until they open the thread it is in.
  const unread = useS((st) => {
    const sid = s.lastRun?.status === 'reported' ? s.lastRun.started?.sessionId : null
    return !!sid && !!threadView(st.rows, st.me, sid)?.unread
  })
  const paused = s.status === 'paused'
  return (
    <div className={ROW} data-schedule={s.id}>
      <Pressable className={OPEN} onClick={() => surface.openSchedule(s, phone)}>
        <Line
          does={s.input}
          where={`${title} · ${whenInWords(s.when, usePull(s))}`}
          next={nextInWords(s, surface.me)}
          last={useLast(s)}
          bad={broken(s)}
          stopped={paused}
          dim={paused && !broken(s)}
          unread={unread}
        />
      </Pressable>
      <span className="flex w-24 flex-none justify-end phone:w-auto">
        <Button size="choice" variant={paused ? 'outline' : 'ghost'} onClick={() => press(() => surface.changeSchedule(s, { status: paused ? 'active' : 'paused' }))}>
          {paused ? 'Resume' : 'Pause'}
        </Button>
      </span>
    </div>
  )
}

function Theirs({ a }: { a: Automation }) {
  return (
    <div className={ROW}>
      <a className={OPEN} href={a.href}>
        <Line
          does={a.does}
          where={`${a.project} · ${whenInWords({ type: 'cron', cron: a.cron, timezone: a.timezone })}`}
          next={a.paused ? 'Paused' : moment(a.nextAt)}
          last={a.lastAt && moment(a.lastAt)}
          dim={a.paused}
        />
        <span className="text-muted-foreground flex w-24 flex-none items-center justify-end gap-1 text-xs phone:hidden">Automation{I.out}</span>
      </a>
    </div>
  )
}
