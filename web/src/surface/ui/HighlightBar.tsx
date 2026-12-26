import { useEffect, useState } from 'react'
import type { HighlightRow } from '@opencomputer/sdk/computer'
import { useSurface } from '../hooks'
import { seqOf } from '../store/passage'
import type { Surface } from '../store/surface-store'
import { PassageActs } from './Acts'
import { copied } from './copy'
import { findPassage, passageIn } from './find-passage'
import { FLOAT, barWidth, usePoint, type Target } from './use-point'

// Work 194: select a passage in a conversation and what can be done with it appears by the end of the
// selection, where the eye and the pointer already are. On a phone it sits above the box, clear of the
// text and of the system's own menu.

interface Sel {
  target: Target & { parts: { at: number; q: string }[] }
  // The highlight the selection is within.
  lit: HighlightRow | null
  // The end of what is selected; `lines`: it runs over a line end.
  x: number
  top: number
  bottom: number
  lines: boolean
}

const coarse = () => matchMedia('(pointer: coarse)').matches

const within = (outer: Range, inner: Range) =>
  outer.compareBoundaryPoints(Range.START_TO_START, inner) <= 0 && outer.compareBoundaryPoints(Range.END_TO_END, inner) >= 0

function read(surface: Surface, sid: string): Sel | null {
  const s = getSelection()
  if (!s || s.isCollapsed || !s.rangeCount) return null
  const r = s.getRangeAt(0)
  const box = document.querySelector<HTMLElement>(`[data-highlight="${sid}"] [data-conversation]`)
  // Only text read in the conversation: not a box in it, a title or the side column.
  const start = r.startContainer instanceof Element ? r.startContainer : r.startContainer.parentElement
  if (!box?.contains(r.startContainer) || start?.closest('textarea, input, [contenteditable]')) return null
  const st = surface.store.getState()
  const parts: Sel['target']['parts'] = []
  const texts: string[] = []
  let lit: HighlightRow | null = null
  for (const el of box.querySelectorAll<HTMLElement>('[data-msg-text]')) {
    if (!r.intersectsNode(el)) continue
    const at = seqOf(st.convos[sid]?.events, el.closest<HTMLElement>('[data-msg]')?.dataset.msg ?? '')
    const p = at === null ? null : passageIn(el, r)
    if (at === null || !p) continue
    parts.push({ at, q: p.q })
    texts.push(copied(p.range, el)?.text ?? p.q)
    for (const h of st.rows.highlight.values()) {
      if (h.sessionId !== sid || h.atSeq !== at) continue
      const found = h.passage === p.q ? p.range : findPassage(el, h.passage)
      if (found && within(found, p.range)) lit = h
    }
  }
  const text = texts.join('\n\n')
  if (!parts.length || text.trim().length < 2) return null
  const rects = [...r.getClientRects()].filter((b) => b.width > 1)
  const last = rects[rects.length - 1] ?? r.getBoundingClientRect()
  const first = rects[0] ?? last
  const view = box.getBoundingClientRect()
  if (!coarse() && (last.bottom < view.top || last.top > view.bottom)) return null
  const lines = last.top - first.top > 4
  return {
    target: { parts, text },
    lit: parts.length === 1 ? lit : null,
    x: lines ? last.right : (first.left + last.right) / 2,
    top: last.top,
    bottom: last.bottom,
    lines,
  }
}

export function HighlightBar({ sid }: { sid: string }) {
  const surface = useSurface()
  const point = usePoint(sid)
  const [sel, setSel] = useState<Sel | null>(null)

  useEffect(() => {
    let t: ReturnType<typeof setTimeout> | undefined
    // Wait for it to settle: no bar flickering under a dragging pointer.
    const soon = () => {
      clearTimeout(t)
      t = setTimeout(() => setSel(read(surface, sid)), 180)
    }
    // Away while the text moves under it, back where the text comes to rest.
    const scroll = (e: Event) => {
      if (coarse() || !(e.target instanceof Element && e.target.matches('[data-conversation]'))) return
      if (getSelection()?.isCollapsed) return
      setSel(null)
      soon()
    }
    document.addEventListener('selectionchange', soon)
    document.addEventListener('scroll', scroll, true)
    return () => {
      clearTimeout(t)
      document.removeEventListener('selectionchange', soon)
      document.removeEventListener('scroll', scroll, true)
    }
  }, [surface, sid])

  const put = () => {
    getSelection()?.removeAllRanges()
    setSel(null)
  }
  const mark = (s: Sel) => {
    if (!s.lit) for (const p of s.target.parts) surface.highlight(sid, p.at, p.q, true)
  }
  const acts = (s: Sel) => ({
    h: () => (s.lit ? surface.highlight(sid, s.lit.atSeq, s.lit.passage, false) : mark(s)),
    c: () => {
      if (!surface.canLink) return
      mark(s)
      point.copy(s.target)
    },
    l: () => {
      mark(s)
      // Within a highlight, it is that highlight that says where it went.
      point.look(s.lit ? { ...s.target, parts: [{ at: s.lit.atSeq, q: s.lit.passage }] } : s.target)
    },
    escape: () => {},
  })

  // With a passage selected these letters are the bar's, not the page's.
  useEffect(() => {
    if (!sel) return
    const key = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.repeat) return
      if (e.target instanceof Element && e.target.closest('textarea, input, [contenteditable]')) return
      const act = (acts(sel) as Record<string, (() => void) | undefined>)[e.key.toLowerCase()]
      if (!act) return
      e.preventDefault()
      e.stopPropagation()
      act()
      put()
    }
    document.addEventListener('keydown', key, true)
    return () => document.removeEventListener('keydown', key, true)
  })

  if (!sel) return null
  const touch = coarse()
  const W = barWidth(surface.canLink, touch)
  // Above the end of a selection on one line; under the end of a longer one, so it covers none of it.
  const below = sel.lines || sel.top < 56
  let style: { top?: number; bottom?: number; left: number } = {
    left: Math.min(Math.max(sel.x - W / 2, 8), innerWidth - W - 8),
    ...(below ? { top: sel.bottom + 8 } : { bottom: innerHeight - sel.top + 8 }),
  }
  if (touch) {
    const pane = document.querySelector<HTMLElement>(`[data-highlight="${sid}"]`)
    const view = pane?.querySelector('[data-conversation]')?.getBoundingClientRect()
    const foot = view?.bottom ?? innerHeight
    const low = sel.bottom > foot - 72
    style = { left: (innerWidth - W) / 2, ...(low ? { top: (view?.top ?? 0) + 8 } : { bottom: innerHeight - foot + 8 }) }
  }
  const act = acts(sel)
  const then = (fn: () => void) => () => {
    fn()
    put()
  }
  return (
    <div
      role="toolbar"
      aria-label="Act on the selected text"
      data-highlight-bar
      className={`${FLOAT} animate-in fade-in-0 zoom-in-97 ease-snappy fixed z-overlay flex items-stretch overflow-hidden duration-150 ${below ? 'origin-top' : 'origin-bottom'}`}
      style={style}
      // Keep the selection while pressing a button.
      onMouseDown={(e) => e.preventDefault()}
    >
      <PassageActs lit={!!sel.lit} onMark={then(act.h)} onCopy={then(act.c)} onLook={then(act.l)} keys side={below && !touch ? 'bottom' : 'top'} />
    </div>
  )
}
