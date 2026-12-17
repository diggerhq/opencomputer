import { useEffect, useMemo, useState, type KeyboardEvent } from 'react'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Kbd } from '@/components/ui/kbd'
import { cn } from '@/lib/utils'
import { useA, useAreas, useOpenArea, useSecond } from '../areas-hooks'
import { workTitle } from '../store/area-views'
import {
  BOX_DRAFT,
  chipOf,
  placingOf,
  stripOf,
  suggestionsOf,
  targetArea,
  validTarget,
  type Target,
} from '../store/box'
import { ms, short } from '../store/times'
import { I } from './icons'
import { MarkdownInput } from './MarkdownInput'
import { oneLayer } from './one-layer'
import { ResultIcon } from './ResultIcon'
import { resultTitle } from './result-text'
import { WorkMark } from './WorkMark'

// The box (design 025 section 5.3): one box at the foot of the column. It
// shows what it talks to as a chip, keeps one draft whatever is selected,
// and carries the last exchange with its target in the strip above the
// input: the person's words, the state line, the reply, and the placing line
// with "not this?". The rules are in store/box.ts; this file draws them.

// Put the cursor in the box (`r`, an ask's "Type the answer").
export const focusBox = () => document.querySelector<HTMLElement>(`[data-draft="${BOX_DRAFT}"]`)?.focus()

const LINK = 'text-muted-foreground hover:text-foreground rounded-sm underline decoration-[color-mix(in_oklab,currentColor_35%,transparent)] underline-offset-3 outline-none focus-visible:text-foreground'

export function Box({ autoFocus }: { autoFocus?: boolean }) {
  const areas = useAreas()
  const openArea = useOpenArea()
  const rows = useA((s) => s.rows)
  const held = useA((s) => s.target)
  const draft = useA((s) => s.drafts[BOX_DRAFT] ?? '')
  const pinned = useA((s) => s.boxFiles > 0)
  const recent = useA((s) => s.recent)
  const now = useA((s) => s.now)
  const outdated = useA((s) => s.status === 'outdated')
  const target = openArea ? validTarget(held, rows, openArea) : null

  // "Empty and clicked": what the person was last close to.
  const [listOpen, setListOpen] = useState(false)
  const [hi, setHi] = useState(0)
  const suggestions = useMemo(
    () => (listOpen ? suggestionsOf(recent, rows, now, draft, target) : []),
    // The target is compared by what it names.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [listOpen, recent, rows, now, draft, JSON.stringify(target)],
  )
  const showing = listOpen && suggestions.length > 0
  const at = Math.min(hi, Math.max(0, suggestions.length - 1))

  if (!target) return null
  const chip = chipOf(target, rows, openArea, pinned)

  const take = (work: string) => {
    areas.takeSuggestion(work)
    // What was typed was a filter, not a line.
    areas.setDraft(BOX_DRAFT, '')
    setListOpen(false)
    focusBox()
  }
  const send = (meta: boolean) => {
    // Enter in an empty box is Enter on the selection; ⌘⏎ in one is nothing.
    if (!draft.trim()) {
      if (!meta) areas.focusSelected()
      return
    }
    setListOpen(false)
    areas.send({ now: meta })
  }

  // The keys the box takes ahead of its editor (5.7, "Box focused").
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing) return
    if (!(e.target as HTMLElement).closest('[data-slot=composer-input]')) return
    const took = () => {
      e.preventDefault()
      e.stopPropagation()
    }
    if (e.key === 'Escape') {
      if (showing) return (setListOpen(false), took())
      if (target.to === 'new') return (areas.leaveNew(), took())
      return
    }
    if (showing) {
      if (e.key === 'ArrowDown') return (setHi((at + 1) % suggestions.length), took())
      if (e.key === 'ArrowUp') return (setHi((at - 1 + suggestions.length) % suggestions.length), took())
      // Tab is captured only while the list shows.
      if (e.key === 'Tab' && !e.shiftKey) return (take(suggestions[at].work.id), took())
    }
    if (draft || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return
    if (e.key === 'ArrowDown') return (areas.move(1), took())
    if (e.key === 'ArrowUp') return (areas.move(-1), took())
    if (e.key === 'Backspace' && (target.to === 'new' ? (areas.leaveNew(), true) : areas.clearTarget())) took()
  }

  const placeholder =
    target.to === 'new' ? 'What should be worked on?' : target.to === 'ask' ? 'Type your answer' : 'Say anything'

  return (
    <div
      data-slot="areas-box"
      className="relative"
      onKeyDownCapture={onKey}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setListOpen(false)
      }}
    >
      <Strip target={target} />

      {showing && (
        <ul
          role="listbox"
          aria-label="Work you were last close to"
          className="bg-popover text-popover-foreground absolute right-0 bottom-full left-0 z-10 mb-2 rounded-lg border p-1 shadow-md"
        >
          <li className="text-faint text-meta flex items-center px-2 pt-1 pb-1.5" role="presentation">
            Talk to
            <span className="ml-auto flex items-center gap-1">
              <Kbd>Tab</Kbd> to take
            </span>
          </li>
          {suggestions.map((s, i) => (
            <li key={s.work.id} role="option" aria-selected={i === at}>
              <button
                type="button"
                tabIndex={-1}
                className={cn(
                  'hover:bg-row-hover flex min-h-8 w-full items-center gap-2 rounded-md px-2 text-left outline-none max-[700px]:min-h-11',
                  i === at && 'bg-row-selected',
                )}
                // The click must not take the cursor out of the box.
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => take(s.work.id)}
              >
                <span className="text-strong truncate font-medium">{workTitle(s.work)}</span>
                {s.area && s.area.id !== openArea && <span className="text-faint flex-none">{s.area.name}</span>}
                <span className="text-muted-foreground text-meta ml-auto flex-none pl-3">{s.why}</span>
              </button>
            </li>
          ))}
        </ul>
      )}

      <div className="bg-card focus-within:border-input shadow-raised flex flex-col gap-1 rounded-xl border p-1.5 transition-[border-color,box-shadow] duration-150">
        <div
          onPointerDown={() => {
            if (!draft) {
              setHi(0)
              setListOpen(true)
            }
          }}
        >
          <MarkdownInput
            draftKey={BOX_DRAFT}
            placeholder={placeholder}
            focus={autoFocus}
            value={draft}
            onChange={(t) => {
              areas.setDraft(BOX_DRAFT, t)
              setHi(0)
            }}
            onSend={(e) => send(e.meta)}
          />
        </div>
        <div className="flex min-h-7 items-center gap-1.5 pl-1.5">
          <span
            data-slot="box-chip"
            className={cn(
              'bg-secondary text-foreground text-meta inline-flex h-6 max-w-[70%] min-w-0 items-center gap-1 rounded-md pl-2',
              chip.clearable && !chip.pinned ? 'pr-0.5' : 'pr-2',
            )}
          >
            <span className="sr-only">Talking to: </span>
            <span className="truncate">{chip.text}</span>
            {chip.area && <span className="text-faint flex-none">· {chip.area}</span>}
            {chip.pinned && <span className="text-faint flex-none">· holds files</span>}
            {chip.clearable && !chip.pinned && (
              <button
                type="button"
                aria-label="Clear: talk to the area"
                className="text-muted-foreground hover:bg-row-hover hover:text-foreground flex size-5 flex-none items-center justify-center rounded outline-none focus-visible:bg-row-hover"
                onClick={() => {
                  if (target.to === 'new') areas.leaveNew()
                  else areas.clearTarget()
                  focusBox()
                }}
              >
                {I.x}
              </button>
            )}
          </span>
          {target.to === 'new' && <StartWith />}
          <span className="flex-1" />
          <Button
            size="icon-sm"
            variant={draft.trim() ? 'default' : 'secondary'}
            className="rounded-full"
            aria-label={target.to === 'new' ? 'Start the work' : 'Send'}
            title="Send (Enter)"
            disabled={!draft.trim() || outdated}
            onClick={() => send(false)}
          >
            {I.up}
          </Button>
        </div>
      </div>
    </div>
  )
}

// "New work here": the model and the mode the work starts with.
function StartWith() {
  const areas = useAreas()
  const startWith = useA((s) => s.startWith)
  const pick = (label: string, list: readonly { id: string; label: string; default?: boolean }[], value: string | null, set: (id: string) => void) => {
    const cur = list.find((x) => x.id === value) ?? list.find((x) => x.default) ?? list[0]
    if (!cur) return null
    return (
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="xs" className="text-muted-foreground text-meta font-normal" aria-label={`${label}: ${cur.label}`}>
            {cur.label}
            {I.chev}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" side="top" onEscapeKeyDown={oneLayer} onCloseAutoFocus={(e) => (e.preventDefault(), focusBox())}>
          <DropdownMenuLabel>{label}</DropdownMenuLabel>
          <DropdownMenuRadioGroup value={cur.id} onValueChange={set}>
            {list.map((x) => (
              <DropdownMenuRadioItem key={x.id} value={x.id}>
                {x.label}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    )
  }
  return (
    <>
      {pick('Model', areas.source.models, startWith.model, (model) => areas.setStartWith({ model }))}
      {pick('Mode', areas.source.modes, startWith.mode, (mode) => areas.setStartWith({ mode }))}
    </>
  )
}

// The strip: the last exchange with the box's target. It follows the target
// and is replaced by the next exchange.
function Strip({ target }: { target: Target }) {
  const areas = useAreas()
  const rows = useA((s) => s.rows)
  // A line said to an area not used yet is held under an id made here.
  const sendingAll = useA((s) => s.sending)
  const openArea = useOpenArea()
  const sid = areas.sessionOf(target)
  const session = sid ? (rows.session.get(sid) ?? null) : null
  const sending = sid ? (sendingAll[sid] ?? null) : null
  const doing = useA((s) => (sid ? (s.doing[sid] ?? null) : null))
  const turnTimes = useA((s) => s.turnTimes)
  const online = useA((s) => s.status !== 'offline')
  const minute = useA((s) => s.now)

  const ex = session?.lastExchange ?? null
  const turnId = sending && ex?.turnId !== sending.turnId ? sending.turnId : (ex?.turnId ?? null)
  const moving = !!sending || ex?.state === 'working' || ex?.state === 'received' || ex?.state === 'starting'
  const now = useSecond(moving)

  const work = target.to === 'work' ? rows.work.get(target.work) : target.to === 'ask' ? rows.work.get(rows.ask.get(target.ask)?.workId ?? '') : undefined
  const areaId = targetArea(target, rows) ?? openArea
  const area = areaId ? rows.area.get(areaId) : undefined
  const ops = useMemo(
    () => (sid && turnId ? [...rows.op.values()].filter((o) => o.cause?.session === sid && o.cause.turn === turnId) : []),
    [rows.op, sid, turnId],
  )

  if (target.to === 'new' || !sid || !turnId) return null
  const times = turnTimes[turnId]
  const strip = stripOf({
    exchange: ex,
    sending,
    session,
    to: work ? 'work' : 'area',
    name: work ? workTitle(work) : (area?.name ?? 'it'),
    now,
    online,
    doing,
    saidAt: times?.said ?? null,
    workingSince: times?.working ?? null,
  })
  if (!strip) return null
  const placing = strip.line?.tone === 'reply' || ops.length ? placingOf(ops, rows) : null
  const saidAt = strip.at ?? ms(session?.lastActiveAt)
  const focus = () => areas.go(work ? { screen: 'focus', work: work.id } : areaId ? { screen: 'focus', area: areaId } : { screen: 'home' })
  const line = strip.line
  const others = areas.get().order.filter((id) => id !== areaId)
  const here = areaId ? (areas.get().areas[areaId]?.work ?? []).filter((w) => w.work.id !== placing?.started && w.work.id !== work?.id) : []

  return (
    <div data-slot="box-strip" className="mb-2.5 flex flex-col gap-1.5 px-1">
      <div className="flex items-baseline justify-end gap-2">
        <button type="button" className={cn(LINK, 'text-meta mr-auto no-underline hover:underline')} onClick={focus}>
          earlier
        </button>
        {saidAt !== null && <span className="text-faint text-meta flex-none tabular-nums">{short(saidAt, minute)}</span>}
        <span className="bg-secondary text-foreground max-w-[78%] truncate rounded-2xl px-3 py-1.5">{strip.words.split('\n')[0]}</span>
      </div>
      {line && (
        <div className="flex min-h-5 min-w-0 items-baseline gap-2" data-tone={line.tone}>
          {line.live && <WorkMark mark="working" small className="self-center" />}
          <span
            className={cn(
              'min-w-0 truncate',
              line.tone === 'reply' ? 'text-foreground' : line.tone === 'alert' ? 'text-destructive' : 'text-muted-foreground',
              line.live && 'tabular-nums',
            )}
          >
            {line.text.split('\n')[0]}
          </span>
          {line.action === 'send-now' && (
            <button type="button" className={cn(LINK, 'flex-none')} onClick={() => areas.sendNow(sid)}>
              Send now
            </button>
          )}
          {line.action === 'retry' && (
            <button type="button" className={cn(LINK, 'flex-none')} onClick={() => areas.retry(sid)}>
              Retry
            </button>
          )}
          {strip.more && (
            <button type="button" className={cn(LINK, 'text-meta flex-none')} onClick={focus}>
              more
            </button>
          )}
        </div>
      )}
      {placing && (
        <div className="text-muted-foreground text-meta flex flex-wrap items-center gap-x-1.5 gap-y-1" data-slot="box-placing">
          {placing.parts.length > 0 && <span aria-hidden>→</span>}
          {placing.parts.map((p, i) => (
            <span key={i} className="flex items-center gap-1.5">
              {i > 0 && <span aria-hidden>·</span>}
              {p.text}
              {p.undo && (
                <>
                  <span aria-hidden>·</span>
                  <button type="button" className={LINK} onClick={() => p.undo && areas.undo(p.undo)}>
                    undo
                  </button>
                </>
              )}
            </span>
          ))}
          {placing.parts.length > 0 && (
            <DropdownMenu modal={false}>
              <span aria-hidden>·</span>
              <DropdownMenuTrigger asChild>
                <button type="button" className={LINK}>
                  not this?
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" side="top" className="min-w-60" onEscapeKeyDown={oneLayer}>
                <DropdownMenuLabel>Put this line somewhere else</DropdownMenuLabel>
                {placing.parts
                  .filter((p) => p.undo)
                  .map((p, i) => (
                    <DropdownMenuItem key={i} onSelect={() => p.undo && areas.undo(p.undo)}>
                      Undo: {p.text}
                    </DropdownMenuItem>
                  ))}
                <DropdownMenuSeparator />
                {here.length > 0 && (
                  <DropdownMenuSub>
                    <DropdownMenuSubTrigger>Another piece of existing work</DropdownMenuSubTrigger>
                    <DropdownMenuSubContent onEscapeKeyDown={oneLayer}>
                      {here.map((w) => (
                        <DropdownMenuItem key={w.work.id} onSelect={() => areas.correct({ session: sid, turnId }, { work: w.work.id })}>
                          {workTitle(w.work)}
                        </DropdownMenuItem>
                      ))}
                    </DropdownMenuSubContent>
                  </DropdownMenuSub>
                )}
                {areaId && (
                  <DropdownMenuItem onSelect={() => areas.correct({ session: sid, turnId }, { newIn: areaId })}>
                    New work in {area?.name ?? 'this area'}
                  </DropdownMenuItem>
                )}
                {others.length > 0 && (
                  <DropdownMenuSub>
                    <DropdownMenuSubTrigger>Another area</DropdownMenuSubTrigger>
                    <DropdownMenuSubContent onEscapeKeyDown={oneLayer}>
                      {others.map((id) => (
                        <DropdownMenuItem key={id} onSelect={() => areas.correct({ session: sid, turnId }, { area: id })}>
                          {rows.area.get(id)?.name}
                        </DropdownMenuItem>
                      ))}
                    </DropdownMenuSubContent>
                  </DropdownMenuSub>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
          {placing.made.map((r) => (
            <button
              key={r.id}
              type="button"
              className="bg-card hover:bg-row-hover text-foreground flex h-6 max-w-full min-w-0 items-center gap-1.5 rounded-md border px-2 outline-none focus-visible:bg-row-hover"
              onClick={() => areas.select({ kind: 'result', id: r.id })}
            >
              <ResultIcon result={r} />
              <span className="truncate">{resultTitle(r)}</span>
              <span className="text-faint flex-none">· {r.type === 'pr' ? 'pull request' : r.type}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

// The cursor is in the box on arriving at the default screen with a mouse or
// a trackpad (5.7), and again on each area opened.
export function useBoxFocus(key: string | null) {
  useEffect(() => {
    if (!key || !window.matchMedia('(pointer: fine)').matches) return
    const t = requestAnimationFrame(() => focusBox())
    return () => cancelAnimationFrame(t)
  }, [key])
}
