import {
  defaultRangeExtractor,
  useVirtualizer,
  type Range,
} from '@tanstack/react-virtual'
import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { PaintMark, WaitMark } from '@/components/page-marks'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Pressable } from '@/components/ui/pressable'
import { Skeleton } from '@/components/ui/skeleton'
import { cn } from '@/lib/utils'
import { useList, useS, useSurface } from '../hooks'
import { useIsPhone } from '../phone/context'
import { PHONE } from '../phone/use-phone'
import { isUnfinished, publishedAs } from '../store/bot-calls'
import { nameOf, pinsOf, scheduledView, teamView, threadsOf, threadView, underView, type ListView, type ThreadView } from '../store/views'
import type { Rows } from '../store/rows'
import { linked } from '../store/passage'
import { Hint } from './Acts'
import { I } from './icons'
import { when } from './day-label'
import { Mk, TitleMk } from './Mark'
import { keepItem, markDone, mayPin } from './thread-acts'
import { useConfirm } from './use-confirm'
import { MenuItems, type MenuItem } from './MenuButton'
import { NewBot } from './NewBot'
import { A_BOT } from './start-thread'

// S1, design 026 4.1: the list. Bots, then Threads (things and loose threads together, a
// thing's mark a square), then the Earlier and Done folds, each in `position` order, drawn as one virtual list so a long Earlier
// costs only what is on screen. A thing opens to show the threads under it.

// A row; `data-sel` marks the open one, which J and K move from.
const ROW =
  'group/row relative flex w-full items-center gap-2.5 rounded-md px-2.5 text-left outline-none transition-colors duration-150 hover:duration-0 hover:bg-row-hover focus-visible:bg-row-hover data-sel:bg-row-selected data-[drop]:bg-row-selected data-[drop]:ring-1 data-[drop]:ring-ring/40'
// A section's label: furniture, quieter than the rows it heads.
const SEC = 'text-faint px-2.5 pt-4 pb-1 text-xs font-medium'
// What is pressed in the list and is no thread: a fold, the way to a page. Lit while its page is open.
const GOES = 'hover:bg-row-hover hover:text-foreground focus-visible:bg-row-hover rounded-md outline-none'
const LIT = 'bg-row-selected text-strong'
const FOLD = cn(GOES, 'text-muted-foreground flex w-full items-center gap-2 px-2.5 text-left text-meta phone:min-h-11')
const WH = 'text-faint flex-none text-xs tabular-nums'

// The list's geometry, from one dot. Every row's mark is the same size, whatever
// its depth; a level is a dot and the gap after it, so a child's mark stands
// under its parent's title, and a fold's chevron is centred on the column of
// the marks it holds, its label on the column of their titles.
const DOT = 8
const GAP = 10 // the row's gap-2.5
const PAD = 10 // the row's px-2.5
const STEP = DOT + GAP
const CHEV = 12 // I.chev
const markAt = (depth: number) => PAD + (depth - 1) * STEP // depth 1 is the top
const titleAt = (depth: number) => markAt(depth) + STEP
const chevAt = (depth: number) => markAt(depth) + DOT / 2 - CHEV / 2
const DOT_CLASS = 'size-2'
// A thread with no state to show has a hollow mark in the lines' own ink, barely
// there: its place in the column of marks, not a status.
const QUIET = 'shadow-[inset_0_0_0_1px_var(--guide)]'
const QUIET_IN = '[&>span]:shadow-[inset_0_0_0_1px_var(--guide)]'

// A barely visible dashed line from a thread's mark down to the last thread
// under it, the way an editor draws indent guides: which thread a row is under,
// without reading the indent. It is drawn in three parts. The stem starts a
// little below the mark, in the thread's own row. The rows under it carry it on,
// edge to edge, their heights multiples of the 4px dash so it never skips. In
// the last one it stops beside the mark, short of the thread that comes next.
const lineAt = (level: number) => markAt(level) + DOT / 2 - 0.5

function Stem({ level, on = true, className }: { level: number; on?: boolean; className: string }) {
  return (
    <span
      aria-hidden
      className={cn(
        'pointer-events-none absolute bottom-0 w-px transition-opacity duration-100 motion-reduce:transition-none',
        !on && 'opacity-0',
        className,
      )}
      // Measured from the row's foot, where the next row takes it up.
      style={{ left: lineAt(level), backgroundImage: 'repeating-linear-gradient(to top, transparent 0 2px, var(--guide) 2px 4px)' }}
    />
  )
}

// `n` levels above this row, of which the first `on` go on in the row below.
function Guides({ n, on }: { n: number; on: number }) {
  if (n < 1) return null
  return (
    <span aria-hidden className="pointer-events-none absolute inset-y-0 left-0">
      {Array.from({ length: n }, (_, i) => (
        <span
          key={i}
          className={cn('absolute top-0 w-px', i < on ? 'bottom-0' : 'bottom-1/2')}
          style={{ left: lineAt(i + 1), backgroundImage: 'repeating-linear-gradient(to bottom, var(--guide) 0 2px, transparent 2px 4px)' }}
        />
      ))}
    </span>
  )
}

// What a row offers under the pointer lies over its right end and never takes
// room from its words: they fade out beneath it, and stay where they are. A
// phone offers nothing there; its row is held instead.
const LINK = 20
const DONE = 22 // Mark done, left of the link
const PIN = 22 // Pin, left of Mark done
const FOLDER = 24 // the chevron of a thing
const UNDER =
  'group-hover/row:[mask-image:linear-gradient(to_left,transparent_var(--over),black_calc(var(--over)+1rem))] group-has-[button:focus-visible]/row:[mask-image:linear-gradient(to_left,transparent_var(--over),black_calc(var(--over)+1rem))] phone:[mask-image:none]!'
const over = (px: number) => ({ '--over': `${px}px` }) as CSSProperties

// A title the row had to cut is read whole by resting on it; one that fits has no tip.
const whole = (e: React.PointerEvent<HTMLElement>) => {
  const el = e.currentTarget
  el.title = el.scrollWidth > el.clientWidth ? (el.textContent ?? '') : ''
}

// The pointer or the focus resting on a thread's row reads its conversation
// ahead, so opening it draws at once (work 139, 7.4).
const REST = 100
function useRest(sid: string) {
  const surface = useSurface()
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])
  const on = () => {
    clearTimeout(timer.current)
    timer.current = setTimeout(() => void surface.ahead(sid), REST)
  }
  const off = () => clearTimeout(timer.current)
  return { onPointerEnter: on, onPointerLeave: off, onFocus: on, onBlur: off }
}

// A thread dragged in the list, by id: dropped on a row it goes under it, on Loose out to the top.
const DRAG_TYPE = 'application/x-oc-thread'

// Where a dragged thread may land, and what dropping it does.
function useDrop(target: string | null, onDrop: (sid: string) => void) {
  const [over, setOver] = useState(false)
  return {
    over,
    props: {
      onDragOver: (e: React.DragEvent) => {
        if (!e.dataTransfer.types.includes(DRAG_TYPE)) return
        e.preventDefault()
        e.dataTransfer.dropEffect = 'move'
        if (!over) setOver(true)
      },
      onDragLeave: () => setOver(false),
      onDrop: (e: React.DragEvent) => {
        setOver(false)
        const sid = e.dataTransfer.getData(DRAG_TYPE)
        if (sid && sid !== target) {
          e.preventDefault()
          onDrop(sid)
        }
      },
    },
  }
}

function useDrag(sid: string) {
  // On a phone a finger that rests on a row holds it (PhoneRowMenu).
  if (useIsPhone()) return {}
  return {
    draggable: true,
    onDragStart: (e: React.DragEvent) => {
      e.dataTransfer.setData(DRAG_TYPE, sid)
      e.dataTransfer.effectAllowed = 'move'
    },
  }
}

// A thread's link from its row (work 194), without opening it: a quiet mark while the pointer is on
// the row. Not a button element: two of the rows are buttons themselves.
function RowLink({ id, className }: { id: string; className?: string }) {
  const surface = useSurface()
  if (!surface.canLink) return null
  return (
    <Hint label="Copy link">
      {/* The keyboard has the thread's own Copy link, ⌘⇧L. */}
      {/* eslint-disable-next-line jsx-a11y/click-events-have-key-events */}
      <span
        role="button"
        tabIndex={-1}
        aria-label="Copy link to this thread"
        data-row-link
        className={cn(
          'text-faint hover:text-foreground hover:bg-foreground/8 pointer-events-none absolute top-1/2 right-2.5 grid size-5 -translate-y-1/2 cursor-pointer place-items-center rounded-sm opacity-0 transition-opacity duration-100 group-hover/row:pointer-events-auto group-hover/row:opacity-100 [&_svg]:size-3.5 [@media(hover:none)]:!hidden phone:hidden!',
          className,
        )}
        onClick={(e) => {
          e.stopPropagation()
          surface.copyLink({ thread: id })
        }}
      >
        {I.link}
      </span>
    </Hint>
  )
}

// A thread opened from its row is opened to answer: its box takes the keys once its page is up. Not on a
// touch screen, where focus would raise the keyboard over what the person came to read.
function openToType(surface: ReturnType<typeof useSurface>, id: string) {
  surface.openThread(id)
  if (matchMedia('(hover: none)').matches) return
  let tries = 20
  const focus = () => {
    const box = document.querySelector<HTMLElement>(`[data-draft="t:${id}"]`)
    if (box) box.focus({ preventScroll: true })
    else if (--tries > 0) requestAnimationFrame(focus)
  }
  requestAnimationFrame(focus)
}

// Mark done from the row, beside its link: the thread's own Done (⌘E), so it asks first where the thread
// page does (threads still running under it, a thread waiting on the person) and Undo brings it back.
function RowDone({ t, right }: { t: ThreadView; right: number }) {
  const surface = useSurface()
  const [confirm, dialog] = useConfirm()
  return (
    <>
      <Hint label="Mark done">
        {/* eslint-disable-next-line jsx-a11y/click-events-have-key-events */}
        <span
          role="button"
          tabIndex={-1}
          aria-label="Mark this thread done"
          data-row-done
          className={ACT}
          style={{ right }}
          onClick={(e) => {
            e.stopPropagation()
            markDone(surface, t, confirm)
          }}
        >
          {I.check}
        </span>
      </Hint>
      {dialog}
    </>
  )
}
const canDone = (t: ThreadView) => !t.done && !t.bot && !t.shared

// What a row offers under the pointer, other than its link, placed from the right by its own room.
const ACT =
  'text-faint hover:text-foreground hover:bg-foreground/8 pointer-events-none absolute top-1/2 grid size-5 -translate-y-1/2 cursor-pointer place-items-center rounded-sm opacity-0 transition-opacity duration-100 group-hover/row:pointer-events-auto group-hover/row:opacity-100 [&_svg]:size-3.5 [@media(hover:none)]:!hidden phone:hidden!'

// Pin from the row, left of Mark done; on a pinned one, Unpin.
function RowPin({ t, right }: { t: ThreadView; right: number }) {
  const surface = useSurface()
  const on = useS((s) => pinsOf(s.rows, s.me).includes(t.id))
  return (
    <Hint label={on ? 'Unpin' : 'Pin'}>
      {/* eslint-disable-next-line jsx-a11y/click-events-have-key-events */}
      <span
        role="button"
        tabIndex={-1}
        aria-label={on ? 'Unpin this thread' : 'Pin this thread'}
        data-row-pin
        className={ACT}
        style={{ right }}
        onClick={(e) => {
          e.stopPropagation()
          surface.pin(t.id, !on)
        }}
      >
        {on ? I.unpin : I.keep}
      </span>
    </Hint>
  )
}

// A right-click on a thread's row: Pin (or Keep in list), and its link, to the clipboard or straight into the open thread's box.
// The menu is the app's own, at the pointer, as PhoneRowMenu's is at the row held.
function RowMenu() {
  const surface = useSurface()
  const open = useS((s) => s.loc.thread)
  const [at, setAt] = useState<{ id: string; x: number; y: number } | null>(null)
  const [shown, setShown] = useState(false)
  useEffect(() => {
    const menu = (e: MouseEvent) => {
      const row = e.target instanceof Element ? e.target.closest<HTMLElement>('[data-slot=surface-list] [data-nav^="thread:"]') : null
      if (!row) return
      const id = row.dataset.nav!.slice(7)
      const t = threadView(surface.get().rows, surface.get().me, id)
      if (!surface.canLink && !(t && keepItem(surface, t))) return
      e.preventDefault()
      setAt({ id, x: e.clientX, y: e.clientY })
      setShown(true)
    }
    document.addEventListener('contextmenu', menu)
    return () => document.removeEventListener('contextmenu', menu)
  }, [surface])
  const put = (id: string) => {
    const key = `t:${open}`
    const st = surface.store.getState()
    const was = st.drafts[key] ?? ''
    const url = surface.linkOf({ thread: id })
    const name = nameOf(st.rows.session.get(id))
    surface.setDraft(key, `${was}${was && !/\s$/.test(was) ? ' ' : ''}${linked(name, url)} `)
    setTimeout(() => document.querySelector<HTMLElement>(`[data-draft="${key}"]`)?.focus(), 30)
  }
  const items = (): MenuItem[] => {
    if (!at) return []
    const list: MenuItem[] = []
    const t = threadView(surface.get().rows, surface.get().me, at.id)
    const keep = t && keepItem(surface, t)
    if (keep) list.push(keep)
    if (surface.canLink) {
      list.push({ label: 'Copy link', onSelect: () => surface.copyLink({ thread: at.id }) })
      if (open && open !== at.id) list.push({ label: 'Link it in the box', onSelect: () => put(at.id) })
    }
    return list
  }
  return (
    <DropdownMenu open={shown && !!at} onOpenChange={setShown}>
      <DropdownMenuTrigger asChild>
        <span aria-hidden className="pointer-events-none fixed size-0" style={at ? { top: at.y, left: at.x } : undefined} />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        sideOffset={0}
        collisionPadding={8}
        className="w-44"
        // The caret goes where the item put it, or stays where it was; never to the pointer's mark.
        onCloseAutoFocus={(e) => e.preventDefault()}
      >
        <MenuItems items={items()} />
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

// A top-level thread: its mark, its name, and one line of where it is. A thing
// with threads under it has a chevron that shows them.
// One bot, two names: the one it was published from says which it is.
const useRowName = (t: ThreadView): string => useS((s) => (!t.bot ? t.title : isUnfinished(s.bots[t.id]) ? `${t.title} · not finished` : publishedAs(s.bots, t.id) ? `${t.title} · only you` : t.title))

function TopRow({ t, open, kids, dim }: { t: ThreadView; open: boolean; kids: boolean; dim?: boolean }) {
  const surface = useSurface()
  const name = useRowName(t)
  const sel = useS((s) => s.loc.thread === t.id)
  const rest = useRest(t.id)
  const drag = useDrag(t.id)
  const drop = useDrop(t.id, (sid) => surface.place(sid, t.id))
  // A loose thread is one line, so a thing (its status under its title) stands out without a word.
  const line = t.thing ? t.under || t.line : ''
  // Mark done's place from the right: past the chevron and the link, when there are.
  const done = 10 + (kids ? FOLDER : 0) + (surface.canLink ? DONE : 0)
  return (
    <div
      className={cn(ROW, line ? 'py-1.5' : 'h-8', 'phone:h-auto phone:min-h-11')}
      role="button"
      tabIndex={0}
      data-nav={`thread:${t.id}`}
      data-sel={sel || undefined}
      data-mark={t.mark ?? ''}
      data-drop={drop.over || undefined}
      onClick={() => openToType(surface, t.id)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && e.target === e.currentTarget) openToType(surface, t.id)
      }}
      {...rest}
      {...drag}
      {...drop.props}
    >
      {/* The stem's height leaves the same gap under the mark on one line as on two. */}
      {kids && <Stem level={1} on={open} className={line ? 'h-6' : 'h-2 phone:h-3'} />}
      {line ? (
        <TitleMk mark={t.mark} square={t.thing} stack={t.thing && kids} className={cn('[&>span]:size-2', !t.mark && QUIET_IN)} />
      ) : (
        <Mk mark={t.mark} square={t.thing} stack={t.thing && kids} className={cn(DOT_CLASS, !t.mark && QUIET)} />
      )}
      {/* A closed thing's chevron always shows, so it has its own room; an open one's comes with the pointer, and on a phone always. */}
      <span
        className={cn('min-w-0 flex-1', UNDER, kids && (open ? 'phone:pr-7.5' : 'pr-7.5'))}
        style={over((surface.canLink ? LINK : 0) + (canDone(t) ? DONE : 0) + (mayPin(t) ? PIN : 0) + (kids ? FOLDER : 0))}
      >
        <span
          className={cn(
            'block truncate',
            dim ? 'text-muted-foreground' : 'text-strong font-medium',
            t.unread && 'text-strong font-semibold',
          )}
          onPointerEnter={whole}
        >
          {name}
        </span>
        {line && (
          <span className="text-muted-foreground block truncate text-xs leading-[1.0625rem]">
            {line}
          </span>
        )}
      </span>
      {canDone(t) && <RowDone t={t} right={done} />}
      {mayPin(t) && <RowPin t={t} right={done + (canDone(t) ? DONE : 0)} />}
      <RowLink id={t.id} className={cn(kids && 'right-8.5')} />
      {kids && (
        <Button
          variant="ghost"
          size="icon-xs"
          tone="faint"
          className={cn(
            'absolute top-1/2 right-1.5 -translate-y-1/2 transition-[opacity,rotate]',
            // A phone has no hover to show it by, and a thumb needs more of it.
            'phone:after:absolute phone:after:-inset-2.5',
            open ? 'opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100 phone:opacity-100' : '-rotate-90',
          )}
          aria-label={open ? 'Hide its threads' : 'Show its threads'}
          aria-expanded={open}
          title={open ? 'Hide its threads' : 'Show its threads'}
          onClick={(e) => {
            e.stopPropagation()
            surface.toggleThing(t.id, open)
          }}
        >
          {I.chev}
        </Button>
      )}
    </div>
  )
}

// A thread under a thing, one line, indented by how deep it is.
function KidRow({ t, kids, on }: { t: ThreadView; kids: boolean; on: number }) {
  const surface = useSurface()
  const name = useRowName(t)
  const sel = useS((s) => s.loc.thread === t.id)
  const rest = useRest(t.id)
  const drag = useDrag(t.id)
  const drop = useDrop(t.id, (sid) => surface.place(sid, t.id))
  return (
    <Pressable
      className={cn(ROW, 'h-7 phone:h-11')}
      style={{ paddingLeft: markAt(t.depth) }}
      data-nav={`thread:${t.id}`}
      data-sel={sel || undefined}
      data-mark={t.mark ?? ''}
      data-drop={drop.over || undefined}
      onClick={() => openToType(surface, t.id)}
      {...rest}
      {...drag}
      {...drop.props}
    >
      <Guides n={t.depth - 1} on={on} />
      {kids && <Stem level={t.depth} className="h-1 phone:h-3" />}
      <Mk mark={t.mark} className={cn(DOT_CLASS, !t.mark && QUIET)} />
      <span
        className={cn('min-w-0 flex-1 truncate', UNDER, t.unread && 'text-strong font-semibold')}
        style={over((surface.canLink ? LINK : 0) + (canDone(t) ? DONE : 0))}
        onPointerEnter={whole}
      >
        {name}
      </span>
      {canDone(t) && <RowDone t={t} right={surface.canLink ? 32 : 10} />}
      <RowLink id={t.id} />
    </Pressable>
  )
}

// A thread in a fold (Earlier, Done, finished): its name and when. Its title
// stands on the column of the fold's label, its mark in the column before it.
// A teammate's thread in Team (work 221): quiet, with whose it is in place of a mark, as it is theirs to answer.
function MateRow({ t }: { t: ThreadView }) {
  const surface = useSurface()
  const sel = useS((s) => s.loc.thread === t.id)
  const owner = t.session.owner
  const who = owner.name || owner.email || 'A teammate'
  const initials = who.split(/[\s@.]+/).filter(Boolean).slice(0, 2).map((w) => w.charAt(0).toUpperCase()).join('')
  return (
    <Pressable
      className={cn(ROW, 'text-muted-foreground h-7 phone:h-11')}
      style={{ paddingLeft: markAt(1) }}
      data-nav={`thread:${t.id}`}
      data-sel={sel || undefined}
      onClick={() => surface.openThread(t.id)}
    >
      <span
        title={who}
        className="bg-muted text-faint -ml-0.5 flex size-4 shrink-0 items-center justify-center rounded-full text-3xs font-medium"
      >
        {initials}
      </span>
      <span className="min-w-0 flex-1 truncate" onPointerEnter={whole}>
        {t.title}
      </span>
      <span className={WH}>{when(t.session.lastActiveAt)}</span>
    </Pressable>
  )
}

function OldRow({ t, depth = 1, guides = 0, on = 0 }: { t: ThreadView; depth?: number; guides?: number; on?: number }) {
  const surface = useSurface()
  const name = useRowName(t)
  const sel = useS((s) => s.loc.thread === t.id)
  const rest = useRest(t.id)
  const finished = t.mark === 'finished'
  const drag = useDrag(t.id)
  const s = t.session
  const outcome = t.done && t.outcome !== 'done' ? (t.outcome ?? undefined) : undefined
  return (
    <Pressable
      className={cn(ROW, 'text-muted-foreground h-7 phone:h-11')}
      style={{ paddingLeft: markAt(depth) }}
      data-nav={`thread:${t.id}`}
      data-sel={sel || undefined}
      onClick={() => openToType(surface, t.id)}
      {...rest}
      {...drag}
    >
      <Guides n={guides} on={on} />
      <Mk mark={finished ? 'finished' : null} className={cn(DOT_CLASS, !finished && QUIET)} />
      {/* A done thread's outcome is free text; it is the title's tip, so the title keeps its room. */}
      <span className="min-w-0 flex-1 truncate" title={outcome} onPointerEnter={outcome ? undefined : whole}>
        {name}
      </span>
      {/* The link takes the date's place under the pointer. */}
      <span className={cn(WH, surface.canLink && 'transition-opacity duration-100 group-hover/row:opacity-0')}>
        {when(t.done ? s.doneAt : (s.earlierAt ?? s.lastActiveAt))}
      </span>
      <RowLink id={t.id} />
    </Pressable>
  )
}

// Its bots' label, with the way to one more: its "+" opens New bot, which says what a bot is for and offers kinds to
// start from. There with no bots too, as that is where a person finds out that there can be one: it then says what a
// bot is, and its "+" shows without the pointer.
function BotsLabel({ none }: { none: boolean }) {
  const surface = useSurface()
  const on = useS((s) => s.loc.bots)
  const [making, setMaking] = useState(false)
  const label = (
    <div className={cn(SEC, 'group/sec relative')}>
      {/* The way to the page of them. No `data-nav`: J and K go through threads. */}
      <Pressable
        aria-current={on ? 'page' : undefined}
        className={cn(GOES, 'relative -mx-1.5 -my-0.5 px-1.5 py-0.5 phone:after:absolute phone:after:-inset-x-2.5 phone:after:-inset-y-3', on && LIT)}
        onClick={() => surface.openBots()}
      >
        Bots
      </Pressable>
      <Hint label="New bot">
        <Button
          variant="ghost"
          size="icon-xs"
          tone="faint"
          className={cn(
            'absolute right-1.5 bottom-0 transition-opacity phone:after:absolute phone:after:-inset-x-2.5 phone:after:-top-3 phone:after:bottom-0',
            !none && 'opacity-0 group-hover/sec:opacity-100 focus-visible:opacity-100 phone:opacity-100 [@media(hover:none)]:opacity-100',
          )}
          aria-label="New bot"
          onClick={() => setMaking(true)}
        >
          {I.plus}
        </Button>
      </Hint>
      {making && <NewBot close={() => setMaking(false)} />}
    </div>
  )
  if (!none) return label
  return (
    <>
      {label}
      <p className="text-muted-foreground h-6 truncate px-2.5 text-meta">{A_BOT}</p>
    </>
  )
}

const PinnedLabel = () => <div className={SEC}>Pinned</div>

function ThreadsLabel({ flip }: { flip: boolean }) {
  const surface = useSurface()
  // Dropped here, a thread goes out to the top.
  const drop = useDrop(null, (sid) => surface.place(sid, null))
  return (
    <div className={cn(SEC, 'flex items-center rounded-md', drop.over && 'bg-row-selected')} {...drop.props}>
      <span className="flex-1">Threads</span>
      {flip && <ListFlip />}
    </div>
  )
}

// Mine is the person's own threads; Team is only shared ones, theirs then teammates' (work 221). Kept per device.
function ListFlip() {
  const surface = useSurface()
  const mode = useS((s) => s.listMode)
  const opt = (m: 'mine' | 'team', label: string) => (
    <Pressable
      type="button"
      aria-pressed={mode === m}
      className={cn(
        'rounded px-1.5 py-0.5 outline-none focus-visible:ring-2 focus-visible:ring-ring',
        mode === m ? 'bg-row-selected text-strong' : 'hover:text-muted-foreground',
      )}
      onClick={() => surface.setListMode(m)}
    >
      {label}
    </Pressable>
  )
  return (
    <span className="-my-0.5 flex gap-0.5" role="group" aria-label="Show">
      {opt('mine', 'Mine')}
      {opt('team', 'Team')}
    </span>
  )
}

// The way to Scheduled (design 027 4.3): a place, lit while it is open. There with nothing scheduled
// too, as that is where a person finds out that a thread can be.
function Scheduled({ n }: { n: number }) {
  const surface = useSurface()
  const on = useS((s) => s.loc.scheduled)
  return (
    <Pressable
      data-nav="scheduled"
      aria-current={on ? 'page' : undefined}
      className={cn(FOLD, 'h-8 phone:h-11', on && LIT)}
      style={{ paddingLeft: chevAt(1) }}
      onClick={() => surface.openScheduled()}
    >
      <span className="-ml-0.5 flex [&_svg]:size-3.5">{I.clock}</span>
      Scheduled {n > 0 && <span className="text-faint tabular-nums">{n}</span>}
    </Pressable>
  )
}

// The list as rows, in the order they are drawn.
type Row =
  | { kind: 'bots'; key: string; none: boolean }
  | { kind: 'pinned'; key: string }
  | { kind: 'threads'; key: string; flip: boolean }
  | { kind: 'top'; key: string; t: ThreadView; open: boolean; kids: boolean; apart: boolean; dim?: boolean }
  | { kind: 'kid'; key: string; t: ThreadView; kids: boolean }
  | { kind: 'finished'; key: string; parent: string; n: number; depth: number; open: boolean }
  | { kind: 'old'; key: string; t: ThreadView; depth?: number; guides?: number }
  | { kind: 'fold'; key: string; what: 'earlier' | 'done'; n: number; open: boolean }
  | { kind: 'more'; key: string; n: number; what: 'earlier' | 'done' }
  | { kind: 'gap'; key: string }
  | { kind: 'scheduled'; key: string; n: number }
  | { kind: 'team'; key: string; none: boolean }
  | { kind: 'mate'; key: string; t: ThreadView }

type Shown = {
  rows: Rows
  me: string
  open: string | null
  openThings: Record<string, boolean>
  finishedOpen: Record<string, boolean>
  earlierOpen: boolean
  doneOpen: boolean
  more: unknown
  doneNext: unknown
  team: boolean
}

function rowsOf(list: ListView, s: Shown): Row[] {
  const rows: Row[] = []
  // The threads under one, open ones first, then its finished ones folded.
  const under = (sid: string, depth: number) => {
    const u = underView(s.rows, s.me, sid)
    for (const k of u.open) {
      const row = { kind: 'kid' as const, key: `t:${k.id}`, t: k, kids: false }
      const at = rows.push(row)
      under(k.id, depth + 1)
      row.kids = rows.length > at
    }
    if (u.finished.length) {
      const open = !!s.finishedOpen[sid] || u.finished.some((f) => f.id === s.open)
      rows.push({ kind: 'finished', key: `f:${sid}`, parent: sid, n: u.finished.length, depth, open })
      if (open) for (const f of u.finished) rows.push({ kind: 'old', key: `t:${f.id}`, t: f, depth: depth + 1, guides: depth })
    }
  }
  const top = (t: ThreadView, dim?: boolean) => {
    const u = underView(s.rows, s.me, t.id)
    const kids = u.open.length + u.finished.length > 0
    const inside = !!s.open && s.open !== t.id && threadView(s.rows, s.me, s.open)?.topId === t.id
    const open = kids && (s.openThings[t.id] ?? inside)
    rows.push({ kind: 'top', key: `t:${t.id}`, t, open, kids, apart: levels(rows[rows.length - 1]) > 0, dim })
    if (open) under(t.id, 1)
  }
  // Team shows only what the team shares: one's own shared threads, then teammates'.
  // Personal threads and bots, which are always personal, stay in Mine.
  const shared = (t: ThreadView) => !s.team || t.session.access?.mode === 'org'
  if (!s.team) {
    rows.push({ kind: 'bots', key: 'sec:bots', none: !list.bots.length })
    for (const t of list.bots) top(t)
  }
  const pinned = list.pinned.filter(shared)
  if (pinned.length) rows.push({ kind: 'pinned', key: 'sec:pinned' })
  for (const t of pinned) top(t, !t.thing)
  const threads = threadsOf(list).filter(shared)
  // The Mine/Team flip is on the Threads label, there with no thread of one's own too, so Team can be found.
  rows.push({ kind: 'threads', key: 'sec:threads', flip: true })
  for (const t of threads) top(t, !t.thing)
  if (s.team) {
    const mates = teamView(s.rows, s.me)
    rows.push({ kind: 'team', key: 'sec:team', none: !mates.length })
    for (const t of mates) rows.push({ kind: 'mate', key: `m:${t.id}`, t })
  }
  rows.push({ kind: 'gap', key: 'gap:scheduled' }, { kind: 'scheduled', key: 'scheduled', n: scheduledView(s.rows, s.me).length })
  // In Team the folds hold only shared threads, of those loaded so far.
  const earlierList = list.earlier.filter(shared)
  const doneList = list.done.filter(shared)
  const earlierMore = s.team ? 0 : list.earlierMore
  const doneMore = s.team ? 0 : list.doneMore
  if (earlierList.length + earlierMore + doneList.length + doneMore) rows.push({ kind: 'gap', key: 'gap' })
  const earlier = earlierList.length + earlierMore
  if (earlier > 0) {
    rows.push({ kind: 'fold', key: 'fold:earlier', what: 'earlier', n: earlier, open: s.earlierOpen })
    if (s.earlierOpen) {
      for (const t of earlierList) rows.push({ kind: 'old', key: `t:${t.id}`, t })
      if (s.more !== null && earlierMore > 0) rows.push({ kind: 'more', key: 'more', n: earlierMore, what: 'earlier' })
    }
  }
  const done = doneList.length + doneMore
  if (done > 0) {
    rows.push({ kind: 'fold', key: 'fold:done', what: 'done', n: done, open: s.doneOpen })
    if (s.doneOpen) {
      for (const t of doneList) rows.push({ kind: 'old', key: `t:${t.id}`, t })
      if (s.doneNext !== null && doneMore > 0) rows.push({ kind: 'more', key: 'more:done', n: doneMore, what: 'done' })
    }
  }
  return rows
}

// How many levels' lines a row carries.
const levels = (r?: Row) => (r?.kind === 'kid' ? r.t.depth - 1 : r?.kind === 'finished' ? r.depth : r?.kind === 'old' ? (r.guides ?? 0) : 0)

// What the "below" count looks for: a row that needs the person.
const needs = (r: Row) => (r.kind === 'top' || r.kind === 'kid') && (r.t.mark === 'needs' || r.t.mark === 'failed')

// The room above a thread that comes after another's open threads, so those
// stand closer to the one they are under than to the one that follows.
const APART = { wide: 8, phone: 16 } // pt-2 phone:pt-4

// What a row measures, known before it is drawn, so nothing moves when it is.
function sizeOf(r: Row): number {
  const phone = matchMedia(PHONE).matches
  switch (r.kind) {
    case 'pinned':
    case 'threads':
      return 36
    case 'team':
      return r.none ? 60 : 36
    case 'bots':
      return r.none ? 60 : 36
    case 'gap':
      return 10
    case 'top':
      return (r.t.thing && (r.t.under || r.t.line) ? 49 : phone ? 44 : 32) + (r.apart ? APART[phone ? 'phone' : 'wide'] : 0)
    case 'fold':
    case 'scheduled':
      return phone ? 44 : 32
    default:
      return phone ? 44 : 28
  }
}

// Opening or closing a fold: the rows below move to their places, and the new
// ones fade in once those are out of the way. Only then; a row that moves for
// any other reason is simply where it now belongs.
const EASE = 120

// A row's place in the list. One drawn because a fold opened fades in.
function Slot({
  easing,
  start,
  index,
  measure,
  children,
}: {
  easing: boolean
  start: number
  index: number
  measure: (el: Element | null) => void
  children: ReactNode
}) {
  const [arrives] = useState(easing)
  return (
    <div
      ref={measure}
      data-index={index}
      className={cn(
        'absolute top-0 left-0 w-full',
        easing && 'transition-transform duration-[120ms] ease-out motion-reduce:transition-none',
      )}
      style={{ transform: `translateY(${start}px)` }}
    >
      {/* The entrance is on an inner box: its keyframes set a transform, which on the slot
          would replace the slot's own place and draw the row at the top of the list. */}
      {arrives ? (
        <div className="animate-in fade-in-0 slide-in-from-top-1 fill-mode-backwards delay-[40ms] duration-[140ms] ease-out motion-reduce:animate-none">
          {children}
        </div>
      ) : (
        children
      )}
    </div>
  )
}

export function List() {
  const surface = useSurface()
  const phone = useIsPhone()
  const list = useList()
  const rowsNow = useS((s) => s.rows)
  const shown: Shown = {
    rows: rowsNow,
    me: surface.me,
    open: useS((s) => s.loc.thread),
    openThings: useS((s) => s.openThings),
    finishedOpen: useS((s) => s.finishedOpen),
    earlierOpen: useS((s) => s.earlierOpen),
    doneOpen: useS((s) => s.doneOpen),
    more: useS((s) => s.earlierNext),
    doneNext: useS((s) => s.doneNext),
    team: useS((s) => s.listMode === 'team'),
  }
  const synced = useS((s) => s.synced)
  const ref = useRef<HTMLDivElement>(null)
  const rows = rowsOf(list, shown)
  const threads = rows.some((r) => r.kind !== 'gap' && r.kind !== 'scheduled' && r.kind !== 'bots')

  const folds = rows.flatMap((r) => ('open' in r && r.open ? [r.key] : [])).join(' ')
  const [ease, setEase] = useState({ folds, on: false, drawn: threads })
  if (ease.folds !== folds || ease.drawn !== threads)
    setEase({ folds, on: ease.drawn && threads, drawn: threads })
  useEffect(() => {
    if (!ease.on) return
    const id = setTimeout(() => setEase((e) => ({ ...e, on: false })), EASE + 40)
    return () => clearTimeout(id)
  }, [ease.on, ease.folds])

  // J and K move from the open row to its neighbours by what is drawn, so the
  // open row and the rows either side of it are drawn even when out of sight.
  const sel = rows.findIndex((r) => r.key === `t:${shown.open}`)
  const rangeExtractor = useCallback(
    (range: Range) => {
      const at = defaultRangeExtractor(range)
      if (sel < 0) return at
      const keep = [sel - 1, sel, sel + 1].filter((i) => i >= 0 && i < range.count)
      return [...new Set([...at, ...keep])].sort((a, b) => a - b)
    },
    [sel],
  )

  const v = useVirtualizer({
    count: rows.length,
    getScrollElement: () => ref.current,
    estimateSize: (i) => sizeOf(rows[i]),
    getItemKey: (i) => rows[i].key,
    rangeExtractor,
    paddingStart: 0,
    paddingEnd: 12,
    overscan: 10,
  })

  // R9: nothing moves to the top; a row that needs the person out of sight is
  // counted instead, from the rows' measured places rather than what is drawn.
  const bottom = (v.scrollOffset ?? 0) + (v.scrollRect?.height ?? 0) - 8
  const measured = v.measurementsCache
  const below: number[] = []
  if (v.scrollRect?.height)
    rows.forEach((r, i) => {
      if (needs(r) && (measured[i]?.start ?? 0) >= bottom) below.push(i)
    })

  const draw = (r: Row, on: number): ReactNode => {
    switch (r.kind) {
      case 'bots':
        return <BotsLabel none={r.none} />
      case 'pinned':
        return <PinnedLabel />
      case 'threads':
        return <ThreadsLabel flip={r.flip} />
      case 'gap':
        return <div className="h-2.5" />
      case 'top':
        return (
          <div className={cn(r.apart && 'pt-2 phone:pt-4')}>
            <TopRow t={r.t} open={r.open} kids={r.kids} dim={r.dim} />
          </div>
        )
      case 'kid':
        return <KidRow t={r.t} kids={r.kids} on={on} />
      case 'team':
        return (
          <>
            <div className={SEC}>Team</div>
            {r.none && <p className="text-muted-foreground h-6 truncate px-2.5 text-meta">Threads your teammates share show here.</p>}
          </>
        )
      case 'mate':
        return <MateRow t={r.t} />
      case 'old':
        return <OldRow t={r.t} depth={r.depth} guides={r.guides} on={on} />
      case 'finished':
        return (
          <Pressable
            className={cn(FOLD, 'relative h-7')}
            style={{ paddingLeft: chevAt(r.depth + 1) }}
            aria-expanded={r.open}
            onClick={() => surface.toggleFinished(r.parent)}
          >
            <Guides n={r.depth} on={on} />
            <span className={cn('flex transition-transform', !r.open && '-rotate-90')}>{I.chev}</span>
            {r.n} finished
          </Pressable>
        )
      case 'fold':
        return (
          <Pressable
            className={cn(FOLD, 'h-8')}
            style={{ paddingLeft: chevAt(1) }}
            aria-expanded={r.open}
            onClick={() => (r.what === 'earlier' ? surface.toggleEarlier() : surface.toggleDone())}
          >
            <span className={cn('flex transition-transform', !r.open && '-rotate-90')}>{I.chev}</span>
            {r.what === 'earlier' ? 'Earlier' : 'Done'} · {r.n}
          </Pressable>
        )
      case 'scheduled':
        return <Scheduled n={r.n} />
      case 'more':
        return (
          <Pressable className={cn(FOLD, 'h-7')} style={{ paddingLeft: titleAt(1) }} onClick={() => void (r.what === 'earlier' ? surface.loadEarlier() : surface.loadDone())}>
            {r.n} more
          </Pressable>
        )
    }
  }

  if (!threads)
    return (
      <div className="flex-1 px-2 pt-3" data-slot="surface-list">
        {synced ? (
          <>
            <PaintMark of="list" />
            <p className="text-muted-foreground px-2.5 text-meta">Threads you start show up here.</p>
            <BotsLabel none />
            <div className="h-2.5" />
            <Scheduled n={0} />
          </>
        ) : (
          // Held rows are drawn at once; this is only a first visit.
          <div className="space-y-2 px-2 pt-1" aria-label="Loading">
            <WaitMark on="list" />
            {[70, 55, 62].map((w) => (
              <Skeleton key={w} className="h-4" style={{ width: `${w}%` }} />
            ))}
          </div>
        )}
      </div>
    )

  return (
    <>
      <PaintMark of="list" />
      <div className="flex-1 [scrollbar-width:thin] overflow-y-auto px-2" data-slot="surface-list" ref={ref}>
        {/* On a phone a row is held instead (PhoneRowMenu). */}
        {!phone && <RowMenu />}
        <div className="relative" style={{ height: v.getTotalSize() }}>
          {v.getVirtualItems().map((it) => (
            <Slot key={it.key} easing={ease.on} start={it.start} index={it.index} measure={v.measureElement}>
              {draw(rows[it.index], levels(rows[it.index + 1]))}
            </Slot>
          ))}
        </div>
      </div>
      {below.length > 0 && (
        <Button
          variant="float"
          size="xs"
          shape="pill"
          className="absolute bottom-13 left-1/2 z-4 -translate-x-1/2"
          onClick={() => v.scrollToIndex(below[0], { align: 'center', behavior: 'smooth' })}
        >
          <Mk mark="needs" className={DOT_CLASS} />
          {below.length} below
        </Button>
      )}
    </>
  )
}
