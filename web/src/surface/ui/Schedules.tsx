import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import type { ScheduleRow, ScheduleRun } from '@opencomputer/sdk/computer'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Kbd } from '@/components/ui/kbd'
import { Pressable } from '@/components/ui/pressable'
import { Textarea } from '@/components/ui/textarea'
import { Select } from '@/components/form'
import { cn } from '@/lib/utils'
import { useLast, usePull, useS, useSurface } from '../hooks'
import { useIsPhone } from '../phone/context'
import { atOnce } from '../phone/nav'
import { ahead, broken, daysInRange, END_EXAMPLES, endFromWords, endInWords, foldQuiet, localZone, moment, nextInWords, nextTimes, over, runAt, runInWords, tooOften, WHEN_EXAMPLES, whenFromWords, whenInWords } from '../store/schedule-words'
import { reportOf } from '../store/views'
import { I } from './icons'
import { TitleMk } from './Mark'
import { MarkdownInput } from './MarkdownInput'
import { oneLayer } from './one-layer'
import { usePress } from './press'
import { NEW_SCHEDULE, writeWith } from './start-thread'
import { Tip } from './Tip'
import { useConfirm } from './use-confirm'

// A thread's schedules in its side column (design 027 4.2): a row for each, and one opened, whose
// fields are edited where they stand.

export function ScheduleLine({ s, className }: { s: ScheduleRow; className: string }) {
  const surface = useSurface()
  const phone = useIsPhone()
  const last = useLast(s)
  const next = nextInWords(s, surface.me)
  return (
    <Pressable className={cn(className, 'items-start')} data-schedule={s.id} onClick={() => surface.openSchedule(s, phone)}>
      <span className={cn('text-muted-foreground flex h-lh flex-none items-center', broken(s) && 'text-status-error')}>{I.clock}</span>
      <span className="min-w-0 flex-1">
        <span className="block truncate">{whenInWords(s.when, usePull(s))}</span>
        <span className="text-muted-foreground block truncate text-xs">{s.input}</span>
        <span className="text-muted-foreground block truncate text-xs">{last ? `${next} · last: ${last}` : s.status === 'active' ? `${next} · has not run yet` : next}</span>
      </span>
    </Pressable>
  )
}

// Where a thread's schedules will be, while it has none: said to be empty, as the list's Bots are, with the "+" on
// its label to add one. The line opens the same.
export function NoSchedule({ sid }: { sid: string }) {
  const surface = useSurface()
  const phone = useIsPhone()
  return (
    <Pressable
      className="text-muted-foreground hover:text-foreground rounded-md px-2 py-1 text-left text-xs transition-colors phone:min-h-11"
      data-schedule="none"
      onClick={() => writeWith(surface, sid, NEW_SCHEDULE, phone ? atOnce : undefined)}
    >
      None yet. Try “every Monday at 9”.
    </Pressable>
  )
}

export function AddSchedule({ sid }: { sid: string }) {
  const surface = useSurface()
  const phone = useIsPhone()
  return (
    <Tip label="Add a schedule">
      <Button
        variant="ghost"
        size="icon-xs"
        tone="faint"
        className="absolute right-1 bottom-0.5"
        aria-label="Add a schedule"
        onClick={() => writeWith(surface, sid, NEW_SCHEDULE, phone ? atOnce : undefined)}
      >
        {I.plus}
      </Button>
    </Tip>
  )
}

// What wakes a bot when none of its schedules do (design 028 5.10). Nothing to press: it is a rule, not one of them.
export function CheckIn({ at }: { at?: string | null }) {
  if (!at) return null
  const when = ahead(at)
  return <p className="text-muted-foreground px-2 py-1 text-xs text-pretty">OpenComputer wakes it if nothing else does{when && ` · ${when}`}</p>
}

// Label and value on one line, the value's text on one edge down the panel, edited or not.
const FIELD = 'flex w-full items-baseline gap-3 rounded-md px-2 py-2 text-left text-sm phone:min-h-11 phone:py-2.5'
const PRESSED = 'hover:bg-row-hover'
// Its frame stands around that text, so nothing moves when it opens.
const INPUT = 'bg-background dark:bg-background -mx-2 -my-1.5 block h-auto w-[calc(100%+1rem)] rounded-md px-[calc(0.5rem-1px)] py-[calc(0.375rem-1px)] text-sm'

const Label = ({ children }: { children: ReactNode }) => <span className="text-muted-foreground w-13 flex-none text-xs">{children}</span>
const Under = ({ children, bad }: { children: ReactNode; bad?: boolean }) => (
  <span className={cn('mt-1 block text-xs', bad ? 'text-status-error' : 'text-muted-foreground')}>{children}</span>
)

// What can be written in a field, to be read or pressed. The keyboard stays in the field: leaving it would save.
function Examples({ of, note, pick }: { of: string[]; note?: string; pick: (text: string) => void }) {
  return (
    <div className="mt-2.5 text-xs">
      <p className="text-muted-foreground mb-0.5">You can write</p>
      {of.map((x) => (
        <Pressable
          key={x}
          tabIndex={-1}
          className="hover:bg-hover -mx-2 block w-[calc(100%+1rem)] rounded-md px-2 py-1 text-left phone:py-2.5"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => pick(x)}
        >
          {x}
        </Pressable>
      ))}
      {note && <p className="text-muted-foreground mt-1 leading-relaxed text-pretty">{note}</p>}
    </div>
  )
}

type Help = {
  examples: string[]
  note?: string
  /** What the words come to, or why they are not taken. */
  read: (text: string) => { ok: boolean; says: ReactNode }
}

// A long text on its own, as wide as the conversation, written as in the composer. It is written in for a while, so
// only Save and Cancel are taken at their word: Escape, or a press beside it, asks before it drops what was changed.
function WideEditor(props: { title: string; value: string; max: number; save: (text: string) => boolean; close: () => void }) {
  const phone = useIsPhone()
  const [text, setText] = useState(props.value)
  const [confirm, asking] = useConfirm()
  const changed = text.trim() !== props.value.trim()
  const over = text.trim().length - props.max
  const ready = changed && !!text.trim() && over <= 0
  const save = () => {
    if (!changed || (ready && props.save(text.trim()))) props.close()
  }
  const leave = () => (changed ? confirm({ title: 'Discard your changes?', confirmLabel: 'Discard', destructive: true, onConfirm: props.close }) : props.close())
  const title = <DialogTitle className="text-muted-foreground text-meta phone:text-foreground phone:text-base">{props.title}</DialogTitle>
  const says = (
    <span role="status" className={cn('text-meta min-w-0 flex-1', over > 0 ? 'text-status-error' : 'text-muted-foreground')}>
      {over > 0 ? `${over.toLocaleString()} characters too long` : changed && 'Used from the next run'}
    </span>
  )
  const cancel = (
    <Button size="choice" variant="ghost" onClick={props.close}>
      Cancel
    </Button>
  )
  // Filled once there is something to save, as Send is.
  const commit = (
    <Button size="choice" variant={ready ? 'default' : 'secondary'} disabled={!ready} onClick={save}>
      Save
      <Kbd className="phone:hidden pointer-coarse:hidden">⌘↵</Kbd>
    </Button>
  )
  return (
    <Dialog open onOpenChange={(open) => !open && leave()}>
      <DialogContent
        showCloseButton={false}
        aria-describedby={undefined}
        // Held by its top, so it grows downwards only as it is written in.
        className="top-[12vh] flex max-h-[76vh] translate-y-0 flex-col gap-0 overflow-hidden rounded-xl p-0 sm:max-w-180 phone:inset-0 phone:h-dvh phone:max-h-none phone:max-w-none phone:translate-x-0 phone:rounded-none phone:border-0 phone:pt-[env(safe-area-inset-top)]"
        onEscapeKeyDown={oneLayer}
      >
        {phone ? (
          // At the top, where the keyboard does not cover them.
          <div className="grid flex-none grid-cols-[1fr_auto_1fr] items-center px-2 py-2">
            <span>{cancel}</span>
            {title}
            <span className="text-right">{commit}</span>
          </div>
        ) : (
          <div className="flex-none px-5 pt-4 pb-1">{title}</div>
        )}
        <MarkdownInput
          draftKey="schedule"
          placeholder="What it should do when it runs"
          rows={8}
          // On a phone it opens to be read: the keyboard would cover half of it.
          focus={!phone}
          returns
          value={text}
          onChange={setText}
          onSend={save}
          className="flex min-h-0 flex-col px-2.5 [--composer-max:none] phone:flex-1 [&_.cm-editor]:min-h-0 [&_.cm-editor]:flex-1"
        />
        {phone ? (
          <div className="flex-none px-5 pt-1 pb-[max(0.75rem,env(safe-area-inset-bottom))]">{says}</div>
        ) : (
          <div className="flex flex-none items-center gap-1 pt-2 pr-3 pb-3 pl-5">
            {says}
            {cancel}
            {commit}
          </div>
        )}
        {asking}
      </DialogContent>
    </Dialog>
  )
}

// A field that is text until it is pressed. Enter or leaving it saves, Escape does not; what `save`
// refuses stays open to be put right, or is dropped on leaving. `help`: one whose words are read,
// which says what it can read to who presses it, or the mark at its end. `long`, its name when it is
// opened wide: a text of many lines, whose first few stand here; one with more than those opens wide.
function TextField(props: { label: string; value: string; long?: string; max?: number; save: (text: string) => boolean; under?: ReactNode; help?: Help }) {
  const [text, setText] = useState<string | null>(null)
  // Enter was pressed on words that are not taken: until then they may just not be finished.
  const [refused, setRefused] = useState(false)
  const dropped = useRef(false)
  const close = () => setText(null)
  const write = (to: string) => {
    setRefused(false)
    setText(to)
  }
  const shown = useRef<HTMLSpanElement>(null)
  const [wide, setWide] = useState(false)
  const open = () => {
    if (props.long && shown.current && shown.current.scrollHeight > shown.current.clientHeight + 1) return setWide(true)
    dropped.current = false
    write(props.value)
  }
  if (text === null)
    return (
      <div className={cn(FIELD, PRESSED, 'relative')}>
        <Label>{props.label}</Label>
        <span className="min-w-0 flex-1">
          {/* All of the row opens it. */}
          <Pressable data-edit="" aria-label={`${props.label}: ${props.value}`} className={cn('block w-full rounded-sm text-left after:absolute after:inset-0', props.long && 'leading-relaxed')} onClick={open}>
            <span ref={shown} className={cn(props.long && 'line-clamp-4 break-words whitespace-pre-wrap')}>{props.value}</span>
          </Pressable>
          {props.under}
        </span>
        {props.long && wide && <WideEditor title={props.long} value={props.value} max={props.max ?? Infinity} save={props.save} close={() => setWide(false)} />}
        {props.help && (
          <Tip label="What you can write">
            <Pressable aria-label={`${props.label}: what you can write`} className="text-faint hover:text-foreground relative flex h-lh flex-none items-center self-start rounded-sm after:absolute after:-inset-2 phone:after:-inset-3.5 [&_svg]:size-3.5" onClick={open}>
              {I.help}
            </Pressable>
          </Tip>
        )}
      </div>
    )
  const same = text === props.value || text.trim() === props.value
  const done = () => same || props.save(text.trim())
  const read = props.help && !same && text.trim() ? props.help.read(text) : null
  const field = {
    className: cn(INPUT, props.long && 'max-h-72 min-h-20 resize-none leading-relaxed'),
    'aria-label': props.label,
    // Pressed to be edited: the keyboard goes where the person looked, and words that are read are written anew.
    autoFocus: true,
    onFocus: (e: { target: { select: () => void } }) => props.help && e.target.select(),
    value: text,
    maxLength: props.max,
    onChange: (e: { target: { value: string } }) => write(e.target.value),
    onKeyDown: (e: KeyboardEvent) => {
      if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return
      e.preventDefault()
      if (done()) close()
      else setRefused(true)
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
      <div className="min-w-0 flex-1">
        {props.long ? <Textarea {...field} /> : <Input type="text" {...field} />}
        {props.help && (
          <>
            <div role="status" className="mt-3">
              {read ? <Under bad={!read.ok && refused}>{read.says}</Under> : props.under}
            </div>
            <Examples of={props.help.examples} note={props.help.note} pick={write} />
          </>
        )}
      </div>
    </div>
  )
}

const Still = ({ label, value, under }: { label: string; value: string; under?: ReactNode }) => (
  <div className={FIELD}>
    <Label>{label}</Label>
    <span className="min-w-0 flex-1">
      {value}
      {under}
    </span>
  </div>
)

function When({ s }: { s: ScheduleRow }) {
  const surface = useSurface()
  const words = whenInWords(s.when, usePull(s))
  const next = nextInWords(s, surface.me)
  const waits = s.status === 'active' && s.nextAt
  // One moment says it all already.
  const under = waits && s.when.type === 'at' ? null : <Under bad={broken(s) && s.status === 'paused'}>{waits ? `Next: ${next}` : next}</Under>
  // Its own zone, which its words name when it is not the reader's.
  const zone = s.when.type === 'cron' ? s.when.timezone : localZone()
  if (s.when.type === 'event') return <Still label="When" value={words} under={under} />
  return (
    <TextField
      label="When"
      value={words}
      under={under}
      help={{
        examples: WHEN_EXAMPLES,
        note: 'Also a cron line, and a time zone at the end: (Europe/London).',
        read: (text) => {
          const when = whenFromWords(text, zone)
          if (!when) return { ok: false, says: 'Not a time I can read' }
          if (tooOften(when)) return { ok: false, says: 'It can run at most every 15 minutes' }
          return {
            ok: true,
            says: (
              <>
                {when.type === 'cron' && when.timezone !== localZone() && <span className="block">In {when.timezone}. In your time:</span>}
                {nextTimes(when, 3).map((t, i) => (
                  <span key={t} className="block tabular-nums">
                    {i ? 'Then' : 'Next'}: {moment(t)}
                  </span>
                ))}
              </>
            ),
          }
        },
      }}
      save={(text) => {
        const when = whenFromWords(text, zone)
        if (!when || tooOften(when)) return false
        surface.changeSchedule(s, { when })
        return true
      }}
    />
  )
}

// Until when it repeats: a day, or never.
function Ends({ s }: { s: ScheduleRow }) {
  const surface = useSurface()
  if (s.when.type !== 'cron') return <Still label="Ends" value="After it runs" />
  const tooSoon = (endsAt: string | null) => over({ when: s.when, endsAt }, null)
  return (
    <TextField
      label="Ends"
      value={endInWords(s.endsAt)}
      help={{
        examples: END_EXAMPLES,
        read: (text) => {
          const at = endFromWords(text)
          if (at === undefined) return { ok: false, says: 'Not a day I can read' }
          return tooSoon(at) ? { ok: false, says: 'It would end before it runs' } : { ok: true, says: at ? `The last day: ${endInWords(at)}` : 'It goes on until it is stopped' }
        },
      }}
      save={(text) => {
        const endsAt = endFromWords(text)
        if (endsAt === undefined || tooSoon(endsAt)) return false
        if (endsAt !== s.endsAt) surface.changeSchedule(s, { endsAt })
        return true
      }}
    />
  )
}

export function SchedulePanel({ s }: { s: ScheduleRow }) {
  const surface = useSurface()
  const press = usePress()
  const paused = s.status === 'paused'
  const [starting, setStarting] = useState(false)
  const run = () => {
    setStarting(true)
    void surface.runSchedule(s).then(() => setStarting(false))
  }
  return (
    <div className="flex-1 overflow-y-auto px-2.5 pb-4">
      <div className="flex flex-col pt-1">
        <When s={s} />
        <TextField
          label="Do"
          long="What to do"
          max={10_000}
          value={s.input}
          save={(input) => {
            if (input) surface.changeSchedule(s, { input })
            return !!input
          }}
        />
        <div className={cn(FIELD, PRESSED)}>
          <Label>Runs in</Label>
          <Select
            value={s.action.type}
            onValueChange={(type) => surface.changeSchedule(s, { action: { type: type as 'session' | 'turn' } })}
            options={[
              { value: 'session', label: 'A new thread each time' },
              { value: 'turn', label: 'This thread' },
            ]}
            className="h-auto min-w-0 flex-1 rounded-sm border-0 p-0"
            onEscapeKeyDown={oneLayer}
          />
        </div>
        <Ends s={s} />
      </div>
      {/* As under a question: the one most likely wanted is tinted, and ending it stands apart. */}
      <div className="flex items-center gap-2 px-2 pt-4 pb-2">
        {paused && (
          <Button size="choice" variant="secondary" onClick={() => press(() => surface.changeSchedule(s, { status: 'active' }))}>
            Resume
          </Button>
        )}
        <Button size="choice" variant="outline" disabled={starting} onClick={() => press(run)}>
          Run now
        </Button>
        {!paused && (
          <Button size="choice" variant="outline" onClick={() => press(() => surface.changeSchedule(s, { status: 'paused' }))}>
            Pause
          </Button>
        )}
        <Button size="choice" variant="ghost" className="-mr-3.5 ml-auto" onClick={() => press(() => surface.stopSchedule(s))}>
          Stop
        </Button>
      </div>
      <Runs s={s} />
    </div>
  )
}

const RUN =
  'hover:bg-row-hover flex min-h-8 w-full min-w-0 items-center gap-2 rounded-md px-2 py-1 text-left text-sm phone:min-h-11'

function Runs({ s }: { s: ScheduleRow }) {
  const surface = useSurface()
  const [{ runs, cursor }, setRead] = useState<{ runs: ScheduleRun[] | null; cursor: string | null }>({ runs: null, cursor: null })
  // Which read failed, to be tried again: the first page, or an earlier one.
  const [failed, setFailed] = useState<'first' | 'more' | null>(null)
  // Read again when the last run is another, or came to something, or a time went by, which may have been skipped.
  const last = `${s.lastRun?.id}:${s.lastRun?.status}:${s.nextAt}`
  const [tries, setTries] = useState(0)
  useEffect(() => {
    let gone = false
    surface.scheduleRuns(s).then(
      (page) => {
        if (gone) return
        // Earlier ones that were asked for stay, unless there is a gap to them.
        setRead((have) => {
          const met = have.runs?.some((h) => page.runs.some((r) => r.id === h.id))
          return met ? { runs: [...page.runs, ...have.runs!.filter((h) => !page.runs.some((r) => r.id === h.id))], cursor: have.cursor } : { runs: page.runs, cursor: page.nextCursor }
        })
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
      setRead((have) => ({ runs: [...(have.runs ?? []), ...page.runs.filter((r) => !have.runs?.some((h) => h.id === r.id))], cursor: page.nextCursor }))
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
        <Pressable className={cn(RUN, 'text-muted-foreground text-xs')} onClick={() => (failed === 'more' ? void more() : setTries(tries + 1))}>
          Could not read its runs. Try again
        </Pressable>
      ) : (
        cursor && (
          <Pressable className={cn(RUN, 'text-muted-foreground text-xs')} onClick={() => void more()}>
            Show earlier
          </Pressable>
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
      <Pressable className={cn(RUN, 'text-muted-foreground text-xs')} aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className={cn('grid w-3.5 flex-none place-items-center transition-transform [&_svg]:size-3', open && 'rotate-90')}>{I.chevR}</span>
        <span className="min-w-0 flex-1">{runs.length} quiet</span>
        <span className="text-faint tabular-nums">{daysInRange(runAt(runs[runs.length - 1]), runAt(runs[0]))}</span>
      </Pressable>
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
    <Pressable className={RUN} data-run={run.id} onClick={() => surface.openThread(opens)}>
      {line}
    </Pressable>
  ) : (
    <div className={cn(RUN, 'hover:bg-transparent')} data-run={run.id}>
      {line}
    </div>
  )
}
