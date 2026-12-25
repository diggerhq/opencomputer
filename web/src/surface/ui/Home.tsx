import { useState, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { derive, type NeedRow, type SettingsPatch } from '@opencomputer/sdk/computer'
import { Button } from '@/components/ui/button'
import { Select } from '@/components/form'
import { cn } from '@/lib/utils'
import { computerQueryKey, getComputer } from '@/managed-agents/computer-api'
import { exampleAsks } from '@/managed-agents/computer-state'
import { trackSuggestionUsed } from '@/managed-agents/computer-analytics'
import { Receipts } from './Receipts'
import { useHome, useList, useS, useSurface, useWorkingCount } from '../hooks'
import { askLine, failureLine, ixOf } from '../store/views'
import { choices } from './ask-choices'
import { BackToList } from './BackToList'
import { Composer } from './Composer'
import { ago } from './day-label'
import { I } from './icons'
import { InspectLink } from './InspectLink'
import { TitleMk } from './Mark'
import { oneLayer } from './one-layer'
import { COMPOSER, IN, MEASURE } from './pane-classes'
import { SettingsPickers } from './SettingsPickers'

// Home (design 026 4.2): what waits for the person as small rows, and at the foot the box, placed
// and drawn as a thread's is. A row opens the conversation where it came from; its chevron opens
// the detail in place, where it can be answered. Home is also where a thread starts: New thread
// (⌘⇧O, /new) lands here with the box focused.

const ROW =
  'group/row flex min-h-10 w-full items-center gap-2 px-3.5 py-2 text-left outline-none'
const LIST = 'divide-border/50 divide-y'

export function Home() {
  const surface = useSurface()
  const home = useHome()
  const list = useList()
  const clear =
    !home.needsYou.length && !home.suggested.length && !home.toLookAt.length
  // The question and the examples are for a person with no threads yet. For
  // anyone else, nothing waiting is one line.
  const first =
    clear &&
    !list.things.length &&
    !list.loose.length &&
    !list.earlier.length &&
    !list.done.length &&
    !list.earlierMore &&
    !list.doneMore
  return (
    <div className={cn(IN, 'bg-background animate-in fade-in-0 absolute inset-0 z-[2] duration-200')}>
      <div className="absolute top-2 left-2 z-[1]" data-phone-only="">
        <BackToList />
      </div>
      <div
        className={cn(
          MEASURE,
          'flex min-h-0 flex-1 flex-col gap-7 overflow-y-auto pt-[max(8vh,2rem)] pb-6 max-[700px]:pt-12',
        )}
      >
        {first ? (
          // No threads yet: a word and work to start with, just over the box.
          <div className="mt-auto flex flex-col gap-3">
            <h2 className="text-center text-xl font-semibold tracking-tight">
              What are you working on?
            </h2>
            <Examples />
          </div>
        ) : clear ? (
          <div className="mt-auto">
            <Clear />
          </div>
        ) : (
          <>
            <Section title="Needs you" count={home.needsYou.length}>
              {home.needsYou.length ? (
                <div className={LIST}>
                  {home.needsYou.map((r) => (
                    <NeedsYou key={`${r.kind}:${r.id}`} r={r} />
                  ))}
                </div>
              ) : (
                <p className="text-muted-foreground flex items-center gap-2 px-3.5 text-sm">
                  <span className="[&_svg]:size-4">{I.check}</span>
                  Nothing needs you.
                </p>
              )}
            </Section>
            {home.suggested.length > 0 && (
              <Section title="Suggested" count={home.suggested.length}>
                <div className={LIST}>
                  {home.suggested.map((r) => (
                    <Suggested key={r.proposal.id} r={r} />
                  ))}
                </div>
              </Section>
            )}
            {home.toLookAt.length > 0 && (
              <Section title="Since you were last here">
                <div className={LIST}>
                  {home.toLookAt.map((r) => (
                    <LookAt key={r.topId} r={r} />
                  ))}
                </div>
              </Section>
            )}
            {surface.host.hotkey && (
              <p className="text-muted-foreground/70 text-center text-xs">
                From any other app: {surface.host.hotkey}.
              </p>
            )}
          </>
        )}
      </div>
      <Receipts sid={null} />
      <Box />
    </div>
  )
}

const COUNT = ['', 'One thread is', 'Two threads are', 'Three threads are', 'Four threads are', 'Five threads are', 'Six threads are', 'Seven threads are', 'Eight threads are', 'Nine threads are']

// A cleared desk: nothing waits, and what goes on without the person.
function Clear() {
  const n = useWorkingCount()
  return (
    <p className="text-muted-foreground text-center text-sm">
      Nothing needs you.{n > 0 && ` ${COUNT[n] ?? `${n} threads are`} working.`}
    </p>
  )
}

function Section(props: { title: string; count?: number; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2">
      <h2 className="text-muted-foreground px-3.5 text-meta font-medium">
        {props.title}
        {props.count ? (
          <span className="text-muted-foreground/60 ml-1.5 tabular-nums">
            {props.count}
          </span>
        ) : null}
      </h2>
      {props.children}
    </section>
  )
}

// The box: a new thread, or a message to one of the things (the scope). Sent to a thing, the person
// stays on home, as the reply lands in its conversation.
function Box() {
  const surface = useSurface()
  const scope = useS((s) => s.scope)
  const things = useList().things
  const [settings, setSettings] = useState<SettingsPatch>({})
  const target = things.find((t) => t.id === scope) ?? null
  return (
    <Composer
      draftKey="new"
      placeholder={
        target ? `Tell ${target.title || 'it'}…` : 'A question, a fix, or something bigger'
      }
      className={COMPOSER}
      // The start box is its composer: New lands in it.
      // eslint-disable-next-line jsx-a11y/no-autofocus
      autoFocus
      onSend={(text) => {
        if (!target) return void surface.start(text, { open: true, draftKey: 'new', settings })
        // The files of the start box were uploaded for a new thread: the send takes them to this one.
        surface.send(target.id, text, { draftKey: 'new' })
        surface.toast({ text: `Sent to ${target.title || 'the thread'}` })
      }}
      tools={
        <div className="flex min-w-0 flex-wrap items-center gap-1">
          {things.length > 0 && (
            <Select
              value={target?.id ?? 'new'}
              onValueChange={(v) => surface.setScope(v === 'new' ? null : v)}
              options={[
                { value: 'new', label: 'New thread' },
                { separator: true },
                ...things.map((t) => ({ value: t.id, label: t.title || 'Untitled' })),
              ]}
              className="text-muted-foreground hover:bg-hover hover:text-foreground h-7 w-auto max-w-48 border-transparent px-2 text-xs whitespace-nowrap"
              onEscapeKeyDown={oneLayer}
            />
          )}
          {!target && (
            <SettingsPickers
              value={settings}
              onChange={(p) => setSettings({ ...settings, ...p })}
            />
          )}
        </div>
      }
    />
  )
}

// With nothing waiting: work to start with.
function Examples() {
  const surface = useSurface()
  // The dashboard's computer status says whether GitHub is connected. The desktop shell does not
  // serve that route, and a 404 there is a console error, so this query stays on the web. Until it
  // is known, suggest work that does not need a repository.
  const computer = useQuery({
    queryKey: computerQueryKey,
    queryFn: getComputer,
    enabled: surface.host.platform === 'web',
    staleTime: 30_000,
    retry: false,
  })
  const repoConnected = computer.data?.github.connected === true
  const asks = exampleAsks(repoConnected).map(
    (a) => a.charAt(0).toUpperCase() + a.slice(1),
  )
  return (
    <div className="flex flex-col gap-2">
      <p className="text-muted-foreground text-center text-sm">
        No need to say what kind of thing it is.
        {surface.host.hotkey && ` From any other app: ${surface.host.hotkey}.`}
      </p>
      {asks.map((ask) => (
        <button
          key={ask}
          type="button"
          className="border-border bg-card text-foreground hover:bg-muted focus-visible:ring-ring/50 rounded-lg border px-3 py-2.5 text-left text-sm transition-colors outline-none focus-visible:ring-3"
          onClick={() => {
            trackSuggestionUsed(repoConnected)
            surface.setDraft('new', ask)
          }}
        >
          {ask}
        </button>
      ))}
    </div>
  )
}

// Where a row came from: its thing, then the thread in it when that is another.
function usePath(threadId: string, topId: string): string {
  return useS((s) => {
    const title = (id: string) => s.rows.session.get(id)?.title || 'New thread'
    return threadId === topId ? title(topId) : `${title(topId)} › ${title(threadId)}`
  })
}

// One row: the chevron, the mark, the line (a click opens the conversation there), the faint meta,
// the buttons; under it, when open, the detail.
function Row(props: {
  mark: 'needs' | 'failed' | null
  text: string
  meta: string
  onOpen: () => void
  buttons?: ReactNode
  detail?: ReactNode
}) {
  const [open, setOpen] = useState(false)
  return (
    <div className="hover:bg-row-hover">
      <div className={ROW}>
        <button
          type="button"
          onClick={props.onOpen}
          className="focus-visible:focus-ring flex min-w-0 flex-1 items-center gap-2.5 rounded-sm text-left outline-none"
        >
          <TitleMk mark={props.mark} small />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm font-medium">
              {props.text}
            </span>
            <span className="text-muted-foreground block truncate text-meta">
              {props.meta}
            </span>
          </span>
        </button>
        {props.buttons && (
          <span className="flex flex-none items-center gap-1 max-[700px]:hidden">
            {props.buttons}
          </span>
        )}
        {props.detail && (
          <button
            type="button"
            aria-label={open ? 'Hide details' : 'Show details'}
            aria-expanded={open}
            onClick={() => setOpen(!open)}
            className="text-muted-foreground hover:bg-hover hover:text-foreground focus-visible:focus-ring -my-1 -mr-1 flex size-7 flex-none items-center justify-center rounded-md outline-none [&_svg]:size-3.5"
          >
            <span
              className={cn(
                'ease-snappy transition-transform duration-150',
                open && 'rotate-90',
              )}
            >
              {I.chevR}
            </span>
          </button>
        )}
      </div>
      {open && props.detail && (
        <div className="flex flex-col gap-2 pr-3.5 pb-3 pl-[31px] text-sm">
          {props.buttons && (
            <span className="flex flex-wrap items-center gap-1 min-[701px]:hidden">
              {props.buttons}
            </span>
          )}
          {props.detail}
        </div>
      )}
    </div>
  )
}

// When it was asked or written: "5m ago", then the day.
const since = (at: string | number | null | undefined) => {
  const a = ago(at)
  return !a ? null : a === 'now' ? 'just now' : /^\d+[mhd]$/.test(a) ? `${a} ago` : a
}

const meta = (...parts: (string | null | undefined)[]) =>
  parts.filter(Boolean).join(' · ')

function NeedsYou({ r }: { r: derive.NeedsYouRow }) {
  const surface = useSurface()
  const path = usePath(r.threadId, r.topId)
  const need = useS((s) => (r.kind === 'need' ? s.rows.need.get(r.id) : undefined))
  const session = useS((s) => s.rows.session.get(r.threadId))
  const ask = r.kind === 'ask' ? session?.asks.find((a) => a.id === r.id) : undefined
  const open = () => surface.openThread(r.threadId, { at: r.atSeq, call: r.atCall })
  const text =
    r.what ??
    (ask
      ? askLine(ask)
      : r.kind === 'failure'
        ? (session && failureLine(session)) || 'It stopped with an error'
        : 'Needs you')
  const m = meta(path, r.holds && `holds ${r.holds}`, since(r.since))
  if (need) return <NeedRowView need={need} text={text} meta={m} onOpen={open} />
  if (ask) {
    const cs = choices(ask)
    return (
      <Row
        mark="needs"
        text={text}
        meta={m}
        onOpen={open}
        buttons={
          cs.length ? (
            cs.slice(0, 3).map((c) => (
              <Button
                key={c.label}
                size="xs"
                variant={c.primary ? 'default' : 'outline'}
                onClick={() => surface.answer(r.threadId, ask.id, c.answer)}
              >
                {c.label}
              </Button>
            ))
          ) : (
            <Button size="xs" variant="outline" onClick={open}>
              Answer
            </Button>
          )
        }
      />
    )
  }
  return (
    <Row
      mark={r.kind === 'failure' ? 'failed' : 'needs'}
      text={text}
      meta={m}
      onOpen={open}
      buttons={
        <Button size="xs" variant="outline" onClick={open}>
          Open
        </Button>
      }
    />
  )
}

// A need: its options as buttons (the recommended one stronger), and in the detail what each does
// and a reply in the person's own words.
function NeedRowView(props: { need: NeedRow; text: string; meta: string; onOpen: () => void }) {
  const surface = useSurface()
  const { need } = props
  const [reply, setReply] = useState('')
  const options = need.options ?? []
  // Short options sit in the row; longer ones, or more than three, in its detail.
  const inRow = options.length <= 3 && options.reduce((n, o) => n + o.label.length, 0) <= 32
  const buttons = options.map((o, i) => (
    <Button
      key={i}
      size="xs"
      variant="outline"
      className={cn(need.recommend === i && 'border-foreground/40')}
      title={o.then ?? undefined}
      onClick={() => surface.answerNeed(need.id, { option: i })}
    >
      {o.label}
    </Button>
  ))
  const send = () => {
    if (!reply.trim()) return
    surface.answerNeed(need.id, { text: reply.trim() })
    setReply('')
  }
  return (
    <Row
      mark="needs"
      text={props.text}
      meta={props.meta}
      onOpen={props.onOpen}
      buttons={inRow && options.length ? buttons : undefined}
      detail={
        <>
          {!inRow && <span className="flex flex-wrap items-center gap-1">{buttons}</span>}
          {need.holds && (
            <p className="text-muted-foreground">Waiting on this: {need.holds}</p>
          )}
          {options.some((o) => o.then) && (
            <ul className="text-muted-foreground flex flex-col gap-0.5">
              {options.map((o, i) => (
                <li key={i}>
                  <span className="text-foreground">{o.label}</span>
                  {need.recommend === i && ' (recommended)'}
                  {o.then && `: ${o.then}`}
                </li>
              ))}
            </ul>
          )}
          <div className="flex items-end gap-2">
            <textarea
              aria-label="Answer"
              rows={1}
              value={reply}
              placeholder="Or say it in your own words…"
              onChange={(e) => setReply(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault()
                  send()
                }
              }}
              className="bg-background focus-visible:focus-ring min-h-8 flex-1 resize-none rounded-md border px-2.5 py-1.5 text-sm outline-none"
            />
            <Button size="sm" disabled={!reply.trim()} onClick={send}>
              Answer
            </Button>
          </div>
          <InspectLink label sid={need.sessionId} call={need.atCall} seq={need.atSeq} />
        </>
      }
    />
  )
}

const ACCEPT: Record<string, string> = { done: 'Mark done', wrap: 'Wrap up', move: 'Move', edit: 'Apply' }
const SAYS: Record<string, string> = {
  done: 'This looks finished',
  wrap: 'Ready to wrap up',
  move: 'Move this',
  edit: 'A change to this',
}

function Suggested({ r }: { r: derive.SuggestedRow }) {
  const surface = useSurface()
  const p = r.proposal
  const path = usePath(r.threadId, useS((s) => derive.topOf(ixOf(s.rows), r.threadId)))
  return (
    <Row
      mark={null}
      text={p.what || SAYS[p.type] || 'A suggestion'}
      meta={path}
      onOpen={() => surface.openThread(r.raisedIn, { at: p.atSeq ?? null, call: p.atCall ?? null })}
      buttons={
        <>
          <Button size="xs" variant="outline" className="border-foreground/40" onClick={() => surface.accept(p.id)}>
            {ACCEPT[p.type] ?? 'Accept'}
          </Button>
          <Button size="xs" variant="ghost" onClick={() => surface.dismissProposal(p.id)}>
            Keep as is
          </Button>
        </>
      }
    />
  )
}

function LookAt({ r }: { r: derive.ToLookAtRow }) {
  const surface = useSurface()
  const title = useS((s) => s.rows.session.get(r.topId)?.title || 'New thread')
  return (
    <Row
      mark={null}
      text={title}
      meta={meta(r.note.what, r.count > 1 ? `${r.count - 1} more` : null, since(r.note.createdAt))}
      onOpen={() =>
        surface.openThread(r.note.sessionId, { at: r.note.atSeq, call: r.note.atCall ?? null })
      }
    />
  )
}
