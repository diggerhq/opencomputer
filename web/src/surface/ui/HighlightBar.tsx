import { useEffect, useState } from 'react'
import { useSurface } from '../hooks'
import { passageKey, removeMark, seqOf, useSpots } from './links'
import { Acts, FLOAT, usePoint, type Target } from './point'

// PROTOTYPE (work 185, 194): point at something in a conversation, a passage by selecting it or a
// whole message by a right-click (or a click on its author line), and the three marks appear on it,
// by the end of what was selected: where the eye and the pointer already are.
// Copy link: the address of that exact place. All three carry it, so each use links two threads.
// Quote: the passage goes into this thread's box, for a few words first, then Send or Elsewhere.
// Look at this: the passage goes Elsewhere at once, with where it came from; the person stays here.

// `time`, `kind`: the message it is in, which names the place. `whole`: the message itself, not a selection.
// `x`, `top`, `bottom`: the end of the selection, or the pointer. `lines`: whether it runs over a line end.
type Sel = { text: string; top: number; bottom: number; x: number; lines: boolean; kind: string | null; time: string | null; whole?: boolean }

const touch = () => matchMedia('(pointer: coarse)').matches

function read(sid: string): Sel | null {
  const s = getSelection()
  if (!s || s.isCollapsed || !s.rangeCount) return null
  const r = s.getRangeAt(0)
  const el = (n: Node | null) =>
    n instanceof Element ? n : (n?.parentElement ?? null)
  const start = el(r.startContainer)
  const end = el(r.endContainer)
  const scope = `[data-highlight="${sid}"]`
  // Only text read in the conversation: not the box, a title or the side column.
  if (!start?.closest(scope) || !end?.closest(scope)) return null
  if (
    !start.closest('[data-index]') ||
    start.closest('textarea, input, [contenteditable]')
  )
    return null
  const text = s.toString().replace(/\s+\n/g, '\n').trim()
  if (text.length < 3) return null
  const rects = [...r.getClientRects()].filter((b) => b.width > 1)
  const last = rects[rects.length - 1] ?? r.getBoundingClientRect()
  const first = rects[0] ?? last
  const msg = start.closest<HTMLElement>('[data-msg]')
  return {
    text,
    top: last.top,
    bottom: last.bottom,
    x: last.top - first.top > 4 ? last.right : (first.left + last.right) / 2,
    lines: last.top - first.top > 4,
    kind: msg?.dataset.msg ?? null,
    time: msg?.dataset.time ?? null,
  }
}

export function HighlightBar({ sid }: { sid: string }) {
  const surface = useSurface()
  const point = usePoint(sid)
  const spots = useSpots(sid)
  const [sel, setSel] = useState<Sel | null>(null)

  useEffect(() => {
    let t: ReturnType<typeof setTimeout> | undefined
    // Wait for the selection to settle: no bar flickering under a dragging pointer.
    const on = () => {
      clearTimeout(t)
      t = setTimeout(() => setSel((was) => read(sid) ?? (was?.whole ? was : null)), 180)
    }
    const off = () => setSel(null)
    // A whole message: right-click on it, or a click on its author line. Its text is read as drawn.
    const whole = (e: MouseEvent) => {
      const t = e.target instanceof Element ? e.target : null
      const msg = t?.closest<HTMLElement>(`[data-highlight="${sid}"] [data-msg]`)
      if (!msg || t?.closest('a, button, [data-highlight-bar]')) return
      if (e.type === 'click' && !t?.closest('[data-msg-line]')) return
      if (e.type === 'contextmenu' && !getSelection()?.isCollapsed) return
      e.preventDefault()
      const body = msg.querySelector<HTMLElement>('[data-msg-text]') ?? msg
      clearTimeout(t0)
      setSel({ text: (body.innerText ?? '').trim(), top: e.clientY - 4, bottom: e.clientY + 4, x: e.clientX, lines: false, kind: msg.dataset.msg ?? null, time: msg.dataset.time ?? null, whole: true })
    }
    let t0: ReturnType<typeof setTimeout> | undefined
    const away = (e: MouseEvent) => {
      if (e.target instanceof Element && e.target.closest('[data-highlight-bar]')) return
      // After this press's own selection change, which would otherwise bring the bar back.
      t0 = setTimeout(() => setSel((s) => (s?.whole ? null : s)), 0)
    }
    document.addEventListener('contextmenu', whole)
    document.addEventListener('click', whole)
    document.addEventListener('mousedown', away)
    document.addEventListener('selectionchange', on)
    // The list scrolls under a fixed bar: hide it rather than chase the text.
    document.addEventListener('scroll', off, true)
    return () => {
      clearTimeout(t)
      document.removeEventListener('selectionchange', on)
      document.removeEventListener('scroll', off, true)
      document.removeEventListener('contextmenu', whole)
      document.removeEventListener('click', whole)
      document.removeEventListener('mousedown', away)
    }
  }, [sid])

  // What is pointed at: this thread, at the message when its event is known.
  const target = (s: Sel): Target => ({
    at: s.kind && s.time ? seqOf(surface.store.getState().convos[sid]?.events, s.kind, s.time) : null,
    text: s.text,
    whole: !!s.whole,
  })
  // Selecting what is already highlighted offers to take it away.
  const lit = (s: Sel) => {
    const t = target(s)
    return s.whole ? undefined : spots.find((g) => g.q !== null && g.at === t.at && g.q === passageKey(t.text))
  }
  const toggle = (s: Sel) => {
    const g = lit(s)
    if (g?.q) removeMark(sid, g.at, g.q)
    else point.mark(target(s))
  }
  const put = () => {
    getSelection()?.removeAllRanges()
    setSel(null)
  }

  // Keyboard: with a passage selected, C copies its link, Q quotes it and L sends it. Bare letters do nothing on read-only text.
  useEffect(() => {
    if (!sel) return
    const key = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return
      const k = e.key.toLowerCase()
      if (k !== 'l' && k !== 'q' && k !== 'c' && k !== 'escape' && !(k === 'h' && !sel.whole)) return
      if (e.target instanceof Element && e.target.closest('textarea, input, [contenteditable]')) return
      e.preventDefault()
      // With a passage selected the letter is the bar's, not the page's (H is otherwise Home).
      e.stopPropagation()
      if (k === 'h') toggle(sel)
      else if (k === 'l') point.look(target(sel))
      else if (k === 'c') point.copy(target(sel))
      else if (k === 'q') point.quote(target(sel))
      put()
    }
    document.addEventListener('keydown', key, true)
    return () => document.removeEventListener('keydown', key, true)
  })

  if (!sel) return null
  // Above the end of a selection on one line; under the end of a longer one, so it never covers
  // what was selected. On a phone the system's own menu sits above and its handles hang below.
  const coarse = touch()
  const below = coarse || sel.lines || sel.top < 56
  // Centred on what it acts on, and kept on the screen.
  const W = (coarse ? 214 : 208) - ((surface.canLink ? 0 : 1) + (sel.whole ? 1 : 0)) * (coarse ? 40 : 34)
  const left = Math.min(Math.max(sel.x - W / 2, 8), innerWidth - W - 8)
  return (
    <div
      role="toolbar"
      aria-label={sel.whole ? 'Act on this message' : 'Act on the selected text'}
      data-highlight-bar
      className={`${FLOAT} animate-in fade-in-0 zoom-in-97 ease-snappy fixed z-50 flex items-stretch overflow-hidden duration-150 ${below ? 'origin-top' : 'origin-bottom'}`}
      style={below ? { top: sel.bottom + (coarse ? 26 : 8), left } : { bottom: innerHeight - sel.top + 8, left }}
      // Keep the selection while pressing a button.
      onMouseDown={(e) => e.preventDefault()}
    >
      <Acts sid={sid} target={() => target(sel)} after={put} keys mark={sel.whole ? undefined : { on: !!lit(sel), toggle: () => toggle(sel) }} what={sel.whole ? 'message' : 'passage'} side={below ? 'bottom' : 'top'} />
    </div>
  )
}
