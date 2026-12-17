import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import type { Ask, AskRow as AskRowT } from '@opencomputer/sdk/computer'
import { Button } from '@/components/ui/button'
import { Kbd } from '@/components/ui/kbd'
import { Textarea } from '@/components/ui/textarea'
import { cn } from '@/lib/utils'
import { useA, useAreas } from '../areas-hooks'
import { askButtons, askOutcome, needKey, opLine, sessionAskLine, workTitle, type NeedItem } from '../store/area-views'
import { harnessKeys, isPlan } from './harness-keys'
import { HarnessAsk } from './HarnessAsk'
import { I } from './icons'
import { WorkMark } from './WorkMark'

// An ask, drawn once (design 025 sections 5.2 and 5.4): its line, what it
// blocks, its area and work, and its buttons with the recommended one first.
// An answer is sent at once. Shared by "where things stand" and "Needs you".
// A `provide` ask takes words or a file in its own field (the box answers it
// too while it is selected); a harness ask of a session is drawn by the
// conversation's `AskBlock`. An answered ask folds to one line (`AskFolded`).

// `1` on an ask answered in a field: its row opens the field (areas-keys.ts).
export const ASK_KEY = 'areas:ask-key'

export function AskCard({
  item,
  selected,
  tab,
  showArea,
  beside,
}: {
  item: NeedItem
  selected: boolean
  // This row is its list's one tab stop.
  tab?: boolean
  // "Needs you" lists across areas: name the area beside the work.
  showArea?: boolean
  // Where a plan opens when there is room beside the list ("Needs you", wide).
  beside?: { open: string | null; set: (ask: string | null) => void }
}) {
  const areas = useAreas()
  const id = needKey(item)
  const select = () => areas.select(selected ? null : { kind: 'ask', id })
  if (item.from === 'session')
    return <SessionAsk item={item} selected={selected} tab={tab} showArea={showArea} beside={beside} onSelect={select} />
  return <OrgAsk ask={item.ask} selected={selected} tab={tab} showArea={showArea} onSelect={select} />
}

const CARD = 'bg-card group/ask relative scroll-my-3 rounded-lg border transition-colors data-sel:border-[color-mix(in_oklab,var(--foreground)_28%,transparent)]'
const HEAD = 'flex min-w-0 flex-1 items-baseline gap-2.5 rounded-tl-lg pt-3 pr-2 pb-1 pl-4 text-left outline-none focus-visible:bg-row-hover'
const WHERE = 'text-faint text-meta max-w-[40%] flex-none truncate pt-3 pr-4 pl-1'
const WHERE_LINK = 'rounded-sm underline-offset-2 outline-none hover:text-foreground hover:underline'

// "GTM · Pricing page rewrite", or "GTM's own" for an area's own ask.
function whereText(area: string | undefined, work: string | null, showArea?: boolean) {
  return [showArea ? area : null, work ?? (!showArea ? `${area ?? 'This area'}'s own` : null)].filter(Boolean).join(' · ')
}

// Beside the ask's line, outside its button: the work's name opens the work
// in focus, an area's own ask the area's conversation (5.4, "every row also
// opens its work in focus"). The keyboard does the same with Enter or `o`.
function Where({ area, work, title, showArea }: { area: { id: string; name: string } | undefined; work: string | null; title: string | null; showArea?: boolean }) {
  const areas = useAreas()
  const text = whereText(area?.name, title, showArea)
  if (!text) return null
  const to = work ? { screen: 'focus' as const, work } : area ? { screen: 'focus' as const, area: area.id } : null
  return (
    <span className={WHERE}>
      {to ? (
        <button type="button" tabIndex={-1} className={WHERE_LINK} title={work ? 'Focus on this work' : 'Focus on this area'} onClick={() => areas.go(to)}>
          {text}
        </button>
      ) : (
        text
      )}
    </span>
  )
}

function OrgWhere({ ask, showArea }: { ask: AskRowT; showArea?: boolean }) {
  const work = useA((s) => (ask.workId ? s.rows.work.get(ask.workId) : undefined))
  const area = useA((s) => s.rows.area.get(ask.areaId ?? work?.areaId ?? ''))
  return <Where area={area} work={work?.id ?? null} title={work ? workTitle(work) : null} showArea={showArea} />
}

// The row listens for `1` while it is selected.
function useAskKey(id: string, selected: boolean, fn: (n: number) => void) {
  const ref = useRef(fn)
  useEffect(() => {
    ref.current = fn
  })
  useEffect(() => {
    if (!selected) return
    const on = (e: Event) => {
      const d = (e as CustomEvent<{ ask: string; n: number }>).detail
      if (d.ask === id) ref.current(d.n)
    }
    window.addEventListener(ASK_KEY, on)
    return () => window.removeEventListener(ASK_KEY, on)
  }, [id, selected])
}

function OrgAsk({
  ask,
  selected,
  tab,
  showArea,
  onSelect,
}: {
  ask: AskRowT
  selected: boolean
  tab?: boolean
  showArea?: boolean
  onSelect: () => void
}) {
  const areas = useAreas()
  const buttons = askButtons(ask)
  // Selected, a choice shows what stands behind each option.
  const compare = selected && buttons.some((b) => b.detail)
  return (
    <li className={CARD} data-sel={selected ? '' : undefined} data-ask={ask.id}>
      <div className="flex items-baseline">
        <button type="button" className={HEAD} aria-expanded={selected} tabIndex={selected || tab ? 0 : -1} onClick={onSelect}>
          <WorkMark mark="yours" className="translate-y-px self-center" />
          <span className="text-strong min-w-0 font-medium">{ask.line}</span>
        </button>
        <OrgWhere ask={ask} showArea={showArea} />
      </div>
      <div className="pr-4 pb-3 pl-[2.375rem]">
        {ask.why && <p className="text-muted-foreground">{ask.why}</p>}
        {compare && (
          <dl className="mt-2.5 grid grid-cols-[minmax(0,max-content)_1fr] gap-x-4 gap-y-1.5 rounded-md border border-dashed px-3 py-2">
            {buttons.map((b) => (
              <div key={b.id} className="contents">
                <dt className="text-foreground flex items-baseline gap-1.5 font-medium">
                  {b.label}
                  {b.recommended && <span className="text-faint text-xs font-normal">recommended</span>}
                </dt>
                <dd className="text-muted-foreground min-w-0">{b.detail ?? '—'}</dd>
              </div>
            ))}
          </dl>
        )}
        {buttons.length > 0 ? (
          <div className="mt-2.5 flex flex-wrap items-center gap-2 max-[700px]:flex-col max-[700px]:items-stretch">
            {buttons.map((b, i) => (
              <Button
                key={b.id}
                size="sm"
                variant={b.recommended ? 'default' : 'outline'}
                title={b.detail}
                onClick={() => areas.answer(ask.id, { choice: b.id }, b.label)}
              >
                {b.label}
                {selected && i < 4 && <Kbd className={cn('ml-1', b.recommended && 'bg-primary-foreground/15 text-inherit shadow-none')}>{i + 1}</Kbd>}
              </Button>
            ))}
          </div>
        ) : ask.accepts === 'file' ? (
          <ProvideFile ask={ask} selected={selected} onSelect={onSelect} />
        ) : (
          <ProvideText ask={ask} selected={selected} onSelect={onSelect} />
        )}
      </div>
    </li>
  )
}

// A `provide` ask that takes words: a field and Send. Enter sends; Shift+Enter is a new line.
function ProvideText({ ask, selected, onSelect }: { ask: AskRowT; selected: boolean; onSelect: () => void }) {
  const areas = useAreas()
  const [text, setText] = useState('')
  const field = useRef<HTMLTextAreaElement>(null)
  useAskKey(ask.id, selected, (n) => n === 0 && field.current?.focus())
  const send = () => {
    const t = text.trim()
    if (t) areas.answer(ask.id, { text: t }, t)
  }
  return (
    <div className="mt-2.5 flex items-end gap-2 max-[700px]:flex-col max-[700px]:items-stretch">
      <Textarea
        ref={field}
        rows={1}
        aria-label={`Answer: ${ask.line}`}
        placeholder="Type the answer"
        className="bg-background min-h-8 flex-1 resize-none py-1.5 text-sm md:text-sm"
        value={text}
        onFocus={() => !selected && onSelect()}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault()
            send()
          }
        }}
      />
      <Button size="sm" disabled={!text.trim()} onClick={send}>
        Send
        {selected && !text && <Kbd className="ml-1 bg-primary-foreground/15 text-inherit shadow-none">1</Kbd>}
      </Button>
    </div>
  )
}

// A `provide` ask that takes a file: a drop zone, the file chosen, and Send.
export function ProvideFile({ ask, selected, onSelect }: { ask: AskRowT; selected: boolean; onSelect: () => void }) {
  const areas = useAreas()
  const id = useId()
  const input = useRef<HTMLInputElement>(null)
  const [file, setFile] = useState<File | null>(null)
  const [over, setOver] = useState(false)
  const [state, setState] = useState<'idle' | 'sending' | 'failed'>('idle')
  useAskKey(ask.id, selected, (n) => n === 0 && (file ? void send() : input.current?.click()))
  const take = (f: File | undefined) => {
    if (!f) return
    setFile(f)
    setState('idle')
    if (!selected) onSelect()
  }
  async function send() {
    if (!file || state === 'sending') return
    setState('sending')
    try {
      await areas.answerFile(ask.id, file)
    } catch {
      setState('failed')
    }
  }
  return (
    <div className="mt-2.5">
      <label
        htmlFor={id}
        className={cn(
          'text-muted-foreground flex min-h-10 cursor-pointer items-center gap-2.5 rounded-md border border-dashed px-3 py-2 transition-colors hover:bg-row-hover',
          over && 'border-foreground/40 bg-row-hover',
        )}
        onDragOver={(e) => {
          e.preventDefault()
          setOver(true)
        }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => {
          e.preventDefault()
          setOver(false)
          take(e.dataTransfer.files[0])
        }}
      >
        <span className="flex-none">{I.attach}</span>
        {file ? (
          <span className="text-foreground min-w-0 flex-1 truncate">
            {file.name} <span className="text-faint">· {size(file.size)}</span>
          </span>
        ) : (
          <span className="min-w-0 flex-1">
            Drop a file here, or <span className="text-foreground underline underline-offset-2">choose one</span>
          </span>
        )}
        <input ref={input} id={id} type="file" className="sr-only" onChange={(e) => take(e.target.files?.[0])} />
      </label>
      <div className="mt-2 flex items-center gap-2">
        <Button size="sm" disabled={!file || state === 'sending'} onClick={() => void send()}>
          {state === 'sending' ? 'Sending…' : 'Send'}
          {selected && state !== 'sending' && <Kbd className="ml-1 bg-primary-foreground/15 text-inherit shadow-none">1</Kbd>}
        </Button>
        {file && state !== 'sending' && (
          <Button size="sm" variant="ghost" className="text-muted-foreground" onClick={() => setFile(null)}>
            Remove
          </Button>
        )}
        {state === 'failed' && (
          <span role="alert" className="text-destructive text-meta">
            The file could not be sent. Try again.
          </span>
        )}
      </div>
    </div>
  )
}

const size = (n: number) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${Math.round(n / 1024)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`)

const text = (v: unknown): string => (typeof v === 'string' ? v : '')

// The line of a harness ask on its row; the detail is `AskBlock`'s.
function harnessLine(ask: Ask): string {
  if (ask.kind === 'approval' && !isPlan(ask)) {
    const tool = text(ask.approval?.toolName)
    if (tool === 'Bash') return 'Asks to run a command'
    if (/^(Edit|MultiEdit|Write|NotebookEdit)$/.test(tool)) return 'Asks to change a file'
    return 'Asks for your OK'
  }
  if (isPlan(ask)) return text(ask.approval?.title) || 'Asks you to review its plan'
  return sessionAskLine(ask)
}

// A harness ask of a session (an approval, a plan, a secret): it holds a
// running turn. An approval's buttons are on the row; a plan and a secret
// open first, a plan beside the list where there is room.
function SessionAsk({
  item,
  selected,
  tab,
  showArea,
  beside,
  onSelect,
}: {
  item: Extract<NeedItem, { from: 'session' }>
  selected: boolean
  tab?: boolean
  showArea?: boolean
  beside?: { open: string | null; set: (ask: string | null) => void }
  onSelect: () => void
}) {
  const work = useA((s) => (item.session.workId ? s.rows.work.get(item.session.workId) : undefined))
  const area = useA((s) => (work ? s.rows.area.get(work.areaId) : undefined))
  const { ask } = item
  const direct = ask.kind === 'approval' && !isPlan(ask)
  const [open, setOpen] = useState(false)
  const keys = harnessKeys(ask)
  const toBeside = !!beside && isPlan(ask)
  const shown = direct || (toBeside ? false : open)
  const besideOpen = toBeside && beside?.open === ask.id
  const toggle = () => {
    if (!selected) onSelect()
    if (toBeside) beside?.set(besideOpen ? null : ask.id)
    else setOpen((o) => !o)
  }
  useAskKey(ask.id, selected, (n) => n === 0 && !direct && toggle())
  const why =
    ask.kind === 'secret'
      ? (typeof ask.secret?.purpose === 'string' && ask.secret.purpose) || 'Its turn waits on this.'
      : isPlan(ask)
        ? 'It will not change anything until the plan is approved.'
        : 'Its turn waits on this.'
  return (
    <li className={CARD} data-sel={selected ? '' : undefined} data-ask={ask.id}>
      <div className="flex items-baseline">
        <button type="button" className={HEAD} aria-expanded={selected} tabIndex={selected || tab ? 0 : -1} onClick={onSelect}>
          <WorkMark mark="yours" className="translate-y-px self-center" />
          <span className="text-strong min-w-0 font-medium">{harnessLine(ask)}</span>
        </button>
        <Where area={area} work={work?.id ?? null} title={work ? workTitle(work) : item.session.title} showArea={showArea} />
      </div>
      <div className="pr-4 pb-3 pl-[2.375rem]">
        {!shown && <p className="text-muted-foreground">{why}</p>}
        {shown && (
          <div className="mt-1.5 [&>div]:max-w-none">
            <HarnessAsk ask={ask} />
          </div>
        )}
        {direct && selected && (
          <p className="text-faint text-meta mt-2 flex flex-wrap items-center gap-x-3 gap-y-1">
            {keys.map((k, i) => (
              <span key={k.label} className="flex items-center gap-1">
                <Kbd>{i + 1}</Kbd> {k.label}
              </span>
            ))}
          </p>
        )}
        {!direct && (
          <div className="mt-2.5 flex flex-wrap items-center gap-2">
            <Button size="sm" variant={shown || besideOpen ? 'outline' : 'default'} aria-expanded={shown || besideOpen} onClick={toggle}>
              {shown || besideOpen ? 'Close' : 'Open'}
              {selected && <Kbd className={cn('ml-1', !(shown || besideOpen) && 'bg-primary-foreground/15 text-inherit shadow-none')}>1</Kbd>}
            </Button>
            {besideOpen && <span className="text-faint text-meta">The plan is open beside the list</span>}
          </div>
        )}
      </div>
    </li>
  )
}

// ---- an answered ask, folded to one line ----

const DECISION: Record<string, [string, string]> = {
  allow: ['Allowed', 'Approved, asking before edits'],
  always: ['Always allowed for this session', 'Approved, accepting edits'],
  deny: ['Not allowed', 'Kept planning'],
}

function harnessOutcome(ask: Ask): string {
  if (ask.status === 'dismissed') return 'Dismissed'
  if (ask.status !== 'answered') return 'Stopped before it was answered'
  if (ask.kind === 'secret') return 'Secret saved'
  const a = (ask.answer ?? {}) as { decision?: string; answers?: { choices?: string[]; text?: string | null }[] }
  if (a.decision) return DECISION[a.decision]?.[isPlan(ask) ? 1 : 0] ?? 'Answered'
  const said = (a.answers ?? []).flatMap((x) => [...(x.choices ?? []), ...(x.text ? [x.text] : [])])
  return said.length ? said.join(' · ') : 'Answered'
}

// What the answer was, and the change it made with its own Undo. There is
// no undo of an answer (design 025 section 4.3).
export function AskFolded({ item, showArea }: { item: NeedItem; showArea?: boolean }) {
  const areas = useAreas()
  const rows = useA((s) => s.rows)
  const org = item.from === 'org' ? item.ask : null
  const workId = org ? org.workId : item.from === 'session' ? item.session.workId : null
  const work = workId ? rows.work.get(workId) : undefined
  const area = rows.area.get(org?.areaId ?? work?.areaId ?? '')
  const line = org ? org.line : item.from === 'session' ? harnessLine(item.ask) : ''
  const outcome = org ? askOutcome(org) : item.from === 'session' ? harnessOutcome(item.ask) : ''
  const lapsed = org ? org.state === 'withdrawn' || org.state === 'void' : false
  const change = org ? [...rows.op.values()].find((o) => o.causeAsk === org.id && !o.undoneBy && o.inverse) : undefined
  let tail: ReactNode = null
  if (change)
    tail = (
      <span className="text-muted-foreground flex flex-none items-center gap-1.5">
        <span aria-hidden>→</span>
        {opLine(change, rows)}
        <button type="button" className="text-foreground underline underline-offset-2 hover:decoration-muted-foreground" onClick={() => areas.undo(change.id)}>
          Undo
        </button>
      </span>
    )
  return (
    <li className="bg-card/60 flex min-h-10 items-center gap-2.5 rounded-lg border border-dashed px-4 py-2" data-ask={item.ask.id} data-folded="">
      <span className={cn('flex size-3.5 flex-none items-center justify-center', lapsed ? 'text-faint' : 'text-muted-foreground')}>{lapsed ? I.x : I.check}</span>
      <span className="text-strong flex-none font-medium max-[700px]:max-w-[50%] max-[700px]:truncate">
        {org?.state === 'void' ? 'Could not be done: ' : org?.state === 'withdrawn' ? 'Withdrawn' : ''}
        {org?.state === 'withdrawn' ? '' : outcome}
      </span>
      <span className="text-muted-foreground min-w-0 flex-1 truncate">{line}</span>
      {tail}
      <span className="text-faint text-meta max-w-[30%] flex-none truncate max-[700px]:hidden">{whereText(area?.name, work ? workTitle(work) : null, showArea)}</span>
    </li>
  )
}
