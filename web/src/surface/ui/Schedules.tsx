import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import type { ScheduleRow, ScheduleRun } from '@opencomputer/sdk/computer'
import { Button } from '@/components/ui/button'
import { Select } from '@/components/form'
import { cn } from '@/lib/utils'
import { useLast, usePull, useS, useSurface } from '../hooks'
import { useIsPhone } from '../phone/context'
import { broken, daysInRange, foldQuiet, localZone, moment, nextInWords, nextTimes, runAt, runInWords, tooOften, whenFromWords, whenInWords } from '../store/schedule-words'
import { reportOf } from '../store/views'
import { I } from './icons'
import { TitleMk } from './Mark'
import { oneLayer } from './one-layer'

// A thread's schedules in its side column (design 027 4.2): a row for each, and one opened, whose
// fields are edited where they stand.

export function ScheduleLine({ s, className }: { s: ScheduleRow; className: string }) {
  const surface = useSurface()
  const phone = useIsPhone()
  const last = useLast(s)
  const next = nextInWords(s, surface.me)
  return (
    <button type="button" className={cn(className, 'items-start')} data-schedule={s.id} onClick={() => surface.openSchedule(s, phone)}>
      <span className={cn('text-muted-foreground flex h-lh flex-none items-center', broken(s) && 'text-status-error')}>{I.clock}</span>
      <span className="min-w-0 flex-1">
        <span className="block truncate">{whenInWords(s.when, usePull(s))}</span>
        <span className="text-muted-foreground block truncate text-xs">{s.input}</span>
        <span className="text-muted-foreground block truncate text-xs">{last ? `${next} · last: ${last}` : s.status === 'active' ? `${next} · has not run yet` : next}</span>
      </span>
    </button>
  )
}

const FIELD = 'flex w-full items-baseline gap-3 rounded-md px-2 py-1.5 text-left text-sm phone:min-h-11'
const INPUT = 'bg-background focus-visible:focus-ring -mx-1.5 -my-0.5 w-full min-w-0 rounded-md border px-1.5 py-0.5 text-sm outline-none'

const Label = ({ children }: { children: ReactNode }) => <span className="text-muted-foreground w-14 flex-none text-xs">{children}</span>

// A field that is text until it is pressed. Enter or leaving it saves, Escape does not; what `save`
// refuses stays open to be put right, or is dropped on leaving.
function TextField(props: { label: string; value: string; long?: boolean; max?: number; save: (text: string) => boolean; under?: (text: string) => ReactNode }) {
  const [text, setText] = useState<string | null>(null)
  const dropped = useRef(false)
  const close = () => setText(null)
  if (text === null)
    return (
      <button
        type="button"
        className={cn(FIELD, 'hover:bg-row-hover focus-visible:bg-row-hover outline-none')}
        onClick={() => {
          dropped.current = false
          setText(props.value)
        }}
      >
        <Label>{props.label}</Label>
        <span className={cn('min-w-0 flex-1', props.long && 'leading-relaxed break-words whitespace-pre-wrap')}>{props.value}</span>
      </button>
    )
  const done = () => text === props.value || text.trim() === props.value || props.save(text.trim())
  const field = {
    className: cn(INPUT, props.long && 'field-sizing-content min-h-20 resize-none leading-relaxed'),
    'aria-label': props.label,
    // Pressed to be edited: the keyboard goes where the person looked.
    autoFocus: true,
    value: text,
    maxLength: props.max,
    onChange: (e: { target: { value: string } }) => setText(e.target.value),
    onKeyDown: (e: KeyboardEvent) => {
      if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return
      e.preventDefault()
      if (done()) close()
    },
    // On the way down: the surface's own Escape leaves the field, which would save it.
    onKeyDownCapture: (e: KeyboardEvent) => {
      if (e.key === 'Escape') dropped.current = true
    },
    onBlur: () => {
      if (!dropped.current) done()
      close()
    },
  }
  return (
    <div className={FIELD}>
      <Label>{props.label}</Label>
      <span className="min-w-0 flex-1">
        {props.long ? <textarea {...field} /> : <input type="text" {...field} />}
        {props.under?.(text)}
      </span>
    </div>
  )
}

function Times({ text, was, zone }: { text: string; was: string; zone: string }) {
  if (text.trim() === was) return null
  const when = whenFromWords(text, zone)
  const often = !!when && tooOften(when)
  return (
    <span className={cn('mt-1.5 block text-xs', when && !often ? 'text-muted-foreground' : 'text-status-error')} role="status">
      {when?.type === 'cron' && !often && when.timezone !== localZone() && <span className="block">In {when.timezone}. In your time:</span>}
      {often
        ? 'It can run at most every 15 minutes.'
        : when
        ? nextTimes(when, 3).map((t) => (
            <span key={t} className="block tabular-nums">
              {moment(t)}
            </span>
          ))
        : 'Not a time I can read. Try “weekdays at 9:00”.'}
    </span>
  )
}

// Until when it repeats: a day, or never.
function Ends({ s }: { s: ScheduleRow }) {
  const surface = useSurface()
  const [open, setOpen] = useState(false)
  if (s.when.type !== 'cron')
    return (
      <div className={FIELD}>
        <Label>Ends</Label>
        <span>After it runs</span>
      </div>
    )
  const day = s.endsAt ? new Date(s.endsAt) : null
  const iso = day ? `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}` : ''
  const set = (endsAt: string | null) => {
    if (endsAt !== s.endsAt) surface.changeSchedule(s, { endsAt })
    setOpen(false)
  }
  if (!open)
    return (
      <button type="button" className={cn(FIELD, 'hover:bg-row-hover focus-visible:bg-row-hover outline-none')} onClick={() => setOpen(true)}>
        <Label>Ends</Label>
        <span>{s.endsAt ? moment(s.endsAt) : 'Never'}</span>
      </button>
    )
  return (
    <div className={cn(FIELD, 'items-center')}>
      <Label>Ends</Label>
      <input
        type="date"
        aria-label="Ends"
        // eslint-disable-next-line jsx-a11y/no-autofocus
        autoFocus
        className={cn(INPUT, 'w-auto')}
        defaultValue={iso}
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.currentTarget.blur()
        }}
        onBlur={(e) => {
          // "Never" is pressed: it says what to do.
          if (e.relatedTarget instanceof HTMLElement && e.relatedTarget.dataset.never !== undefined) return
          const v = e.currentTarget.value
          // The whole of that day is in it.
          set(v && v !== iso ? new Date(`${v}T23:59:59`).toISOString() : s.endsAt)
        }}
      />
      {s.endsAt && (
        // Safari does not focus a pressed button, and the date would be saved first.
        <Button size="xs" variant="ghost" data-never="" onMouseDown={(e) => e.preventDefault()} onClick={() => set(null)}>
          Never
        </Button>
      )}
    </div>
  )
}

export function SchedulePanel({ s }: { s: ScheduleRow }) {
  const surface = useSurface()
  const phone = useIsPhone()
  const pull = usePull(s)
  const words = whenInWords(s.when, pull)
  const paused = s.status === 'paused'
  const size = phone ? 'default' : 'xs'
  const [starting, setStarting] = useState(false)
  // Its own zone, which its words name when it is not the reader's.
  const zone = s.when.type === 'cron' ? s.when.timezone : localZone()
  return (
    <div className="flex-1 overflow-y-auto px-2.5 pb-4">
      <div className="flex flex-col pt-1">
        {s.when.type === 'event' ? (
          <div className={FIELD}>
            <Label>When</Label>
            <span>{words}</span>
          </div>
        ) : (
          <TextField
            label="When"
            value={words}
            under={(text) => <Times text={text} was={words} zone={zone} />}
            save={(text) => {
              const when = whenFromWords(text, zone)
              if (!when || tooOften(when)) return false
              surface.changeSchedule(s, { when })
              return true
            }}
          />
        )}
        <TextField
          label="Do"
          long
          max={10_000}
          value={s.input}
          save={(input) => {
            if (input) surface.changeSchedule(s, { input })
            return !!input
          }}
        />
        <div className={cn(FIELD, 'items-center')}>
          <Label>Runs in</Label>
          <Select
            value={s.action.type}
            onValueChange={(type) => surface.changeSchedule(s, { action: { type: type as 'session' | 'turn' } })}
            options={[
              { value: 'session', label: 'A new thread each time' },
              { value: 'turn', label: 'This thread' },
            ]}
            className="hover:bg-hover -mx-1.5 -my-0.5 h-7 w-auto border-transparent px-1.5"
            onEscapeKeyDown={oneLayer}
          />
        </div>
        <Ends s={s} />
        <div className={FIELD}>
          <Label>Next</Label>
          <span className={cn(broken(s) && paused && 'text-status-error')}>{nextInWords(s, surface.me)}</span>
        </div>
      </div>
      <div className="flex items-center gap-1.5 px-2 pt-3 pb-1">
        <Button size={size} variant="outline" disabled={starting} onClick={() => {
          setStarting(true)
          void surface.runSchedule(s).then(() => setStarting(false))
        }}>
          Run now
        </Button>
        <Button size={size} variant="outline" onClick={() => surface.changeSchedule(s, { status: paused ? 'active' : 'paused' })}>
          {paused ? 'Resume' : 'Pause'}
        </Button>
        <Button size={size} variant="ghost" className="text-muted-foreground" onClick={() => surface.stopSchedule(s)}>
          Stop
        </Button>
      </div>
      <Runs s={s} />
    </div>
  )
}

const RUN =
  'hover:bg-row-hover focus-visible:bg-row-hover flex min-h-8 w-full min-w-0 items-center gap-2 rounded-md px-2 py-1 text-left text-sm outline-none phone:min-h-11'

function Runs({ s }: { s: ScheduleRow }) {
  const surface = useSurface()
  const [runs, setRuns] = useState<ScheduleRun[] | null>(null)
  const [cursor, setCursor] = useState<string | null>(null)
  // Which read failed, to be tried again: the first page, or an earlier one.
  const [failed, setFailed] = useState<'first' | 'more' | null>(null)
  // Read again when the last run is another, or came to something.
  const last = s.lastRun ? `${s.lastRun.id}:${s.lastRun.status}` : ''
  const [tries, setTries] = useState(0)
  useEffect(() => {
    let gone = false
    surface.scheduleRuns(s).then(
      (page) => {
        if (gone) return
        setRuns(page.runs)
        setCursor(page.nextCursor)
        setFailed(null)
      },
      () => !gone && setFailed('first'),
    )
    return () => {
      gone = true
    }
    // The row is a new object with every change to it; its runs are read by its id.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [surface, s.id, last, tries])
  const more = async () => {
    try {
      const page = await surface.scheduleRuns(s, cursor)
      setRuns((have) => [...(have ?? []), ...page.runs.filter((r) => !have?.some((h) => h.id === r.id))])
      setCursor(page.nextCursor)
      setFailed(null)
    } catch {
      setFailed('more')
    }
  }
  if (runs && !runs.length) return <p className="text-muted-foreground px-2 pt-4 text-xs">It has not run yet.</p>
  return (
    <>
      <h3 className="text-muted-foreground px-2 pt-4 pb-1 text-xs font-medium phone:text-meta">Runs</h3>
      {runs && foldQuiet(runs).map((r) => (Array.isArray(r) ? <Quiet key={r[0].id} runs={r} /> : <Run key={r.id} run={r} />))}
      {failed ? (
        <button type="button" className={cn(RUN, 'text-muted-foreground text-xs')} onClick={() => (failed === 'more' ? void more() : setTries(tries + 1))}>
          Could not read its runs. Try again
        </button>
      ) : (
        cursor && (
          <button type="button" className={cn(RUN, 'text-muted-foreground text-xs')} onClick={() => void more()}>
            Show earlier
          </button>
        )
      )}
    </>
  )
}

function Quiet({ runs }: { runs: ScheduleRun[] }) {
  const [open, setOpen] = useState(false)
  if (runs.length === 1) return <Run run={runs[0]} />
  return (
    <>
      <button type="button" className={cn(RUN, 'text-muted-foreground text-xs')} aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className={cn('grid w-3.5 flex-none place-items-center transition-transform [&_svg]:size-3', open && 'rotate-90')}>{I.chevR}</span>
        <span className="min-w-0 flex-1">{runs.length} quiet</span>
        <span className="text-faint tabular-nums">{daysInRange(runAt(runs[runs.length - 1]), runAt(runs[0]))}</span>
      </button>
      {open && runs.map((r) => <Run key={r.id} run={r} />)}
    </>
  )
}

function Run({ run }: { run: ScheduleRun }) {
  const surface = useSurface()
  const said = useS((s) => reportOf(s.rows, run))
  const sid = run.started?.sessionId
  // One in this thread is a turn of it, which is on the page already.
  const opens = sid && sid !== run.sessionId ? sid : null
  const line = (
    <>
      <span className="text-muted-foreground grid w-3.5 flex-none place-items-center">
        {run.status === 'failed' ? <TitleMk mark="failed" small className="self-center" /> : run.status === 'running' ? <TitleMk mark="working" small className="self-center" /> : run.status === 'reported' && I.threads}
      </span>
      <span className={cn('min-w-0 flex-1 truncate', run.status !== 'reported' && 'text-muted-foreground')}>{runInWords(run, said)}</span>
      <span className="text-faint flex-none text-xs tabular-nums">{moment(runAt(run))}</span>
    </>
  )
  return opens ? (
    <button type="button" className={RUN} data-run={run.id} onClick={() => surface.openThread(opens)}>
      {line}
    </button>
  ) : (
    <div className={cn(RUN, 'hover:bg-transparent')} data-run={run.id}>
      {line}
    </div>
  )
}
