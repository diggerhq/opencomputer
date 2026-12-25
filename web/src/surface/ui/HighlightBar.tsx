import { useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { useSurface } from '../hooks'
import { seqOf } from './links'
import { Tip } from './Tip'

// PROTOTYPE (work 185, 194): point at something in a conversation, a passage by selecting it or a
// whole message by a right-click (or a click on its author line), and three actions appear on it.
// Copy link: the address of that exact place. All three carry it, so each use links two threads.
// Look at this: the passage goes Elsewhere at once, with where it came from; the person stays here.
// Quote: the passage goes into this thread's box, for a few words first, then Send or Elsewhere.

// `time`, `kind`: the message it is in, which names the place. `whole`: the message itself, not a selection.
type Sel = { text: string; top: number; bottom: number; left: number; kind: string | null; time: string | null; whole?: boolean }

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
  const b = r.getBoundingClientRect()
  const msg = start.closest<HTMLElement>('[data-msg]')
  return { text, top: b.top, bottom: b.bottom, left: b.left + b.width / 2, kind: msg?.dataset.msg ?? null, time: msg?.dataset.time ?? null }
}

function quoted(text: string): string {
  return text
    .split('\n')
    .map((l) => `> ${l}`)
    .join('\n')
}

export function HighlightBar({ sid }: { sid: string }) {
  const surface = useSurface()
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
      setSel({ text: (body.innerText ?? '').trim(), top: e.clientY - 6, bottom: e.clientY + 6, left: e.clientX, kind: msg.dataset.msg ?? null, time: msg.dataset.time ?? null, whole: true })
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

  // The place pointed at: this thread, at the message when its event is known.
  const place = (s: Sel) => ({
    thread: sid,
    at: s.kind && s.time ? seqOf(surface.store.getState().convos[sid]?.events, s.kind, s.time) : null,
  })
  // Where it came from, as a link: the name is redrawn from the address wherever it is read.
  const origin = (s: Sel) => {
    const url = surface.linkOf(place(s))
    const name = surface.store.getState().rows.session.get(sid)?.title || 'this thread'
    return url ? `[${name}](${url})` : name
  }
  const copy = (s: Sel) => {
    surface.copyLink(place(s))
    getSelection()?.removeAllRanges()
    setSel(null)
  }
  const look = (s: Sel) => {
    surface.elsewhere(sid, `Look at this, from ${origin(s)}:\n\n${quoted(s.text)}`, {
      passage: s.text,
    })
    getSelection()?.removeAllRanges()
    setSel(null)
  }
  const quote = (s: Sel) => {
    const key = `t:${sid}`
    const was = surface.store.getState().drafts[key] ?? ''
    surface.setDraft(key, `${quoted(s.text)}\n\nFrom ${origin(s)}\n\n${was}`)
    getSelection()?.removeAllRanges()
    setSel(null)
    // After the box has drawn the quote: focus it with the caret at the end, under the quote.
    setTimeout(() => {
      const box = document.querySelector<HTMLElement>(`[data-draft="${key}"]`)
      if (!box) return
      box.focus()
      const r = document.createRange()
      r.selectNodeContents(box)
      r.collapse(false)
      getSelection()?.removeAllRanges()
      getSelection()?.addRange(r)
    }, 30)
  }

  // Keyboard: with a passage selected, L looks at it and Q quotes it. Bare letters do nothing on read-only text.
  useEffect(() => {
    if (!sel) return
    const key = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return
      const k = e.key.toLowerCase()
      if (k !== 'l' && k !== 'q' && k !== 'c' && k !== 'escape') return
      if (e.target instanceof Element && e.target.closest('textarea, input, [contenteditable]')) return
      e.preventDefault()
      if (k === 'l') look(sel)
      else if (k === 'c') copy(sel)
      else if (k === 'q') quote(sel)
      else setSel(null)
    }
    document.addEventListener('keydown', key)
    return () => document.removeEventListener('keydown', key)
  })

  if (!sel) return null
  // On a phone the system's own menu sits above a selection: the bar goes under it.
  const below = touch() || sel.top < 64
  const left = Math.min(Math.max(sel.left, 120), innerWidth - 120)
  return (
    <div
      role="toolbar"
      aria-label={sel.whole ? 'Act on this message' : 'Act on the selected text'}
      data-highlight-bar
      className="bg-popover text-popover-foreground fixed z-50 flex -translate-x-1/2 items-center gap-0.5 rounded-lg border p-0.5 shadow-md"
      style={
        below
          ? { top: sel.bottom + 8, left }
          : { top: sel.top - 8, left, transform: 'translate(-50%, -100%)' }
      }
      // Keep the selection while pressing a button.
      onMouseDown={(e) => e.preventDefault()}
    >
      <Tip label="Gets this looked at elsewhere; you stay here · L">
        <Button
          size="sm"
          className="h-7 px-2.5 text-xs"
          onClick={() => look(sel)}
        >
          Look at this
        </Button>
      </Tip>
      <Tip label="Into the box, to add a few words · Q">
        <Button
          variant="ghost"
          size="sm"
          className="h-7 px-2.5 text-xs font-normal"
          onClick={() => quote(sel)}
        >
          Quote
        </Button>
      </Tip>
      {surface.canLink && (
        <Tip label="The address of this exact place · C">
          <Button
            variant="ghost"
            size="sm"
            className="h-7 px-2.5 text-xs font-normal"
            onClick={() => copy(sel)}
          >
            Copy link
          </Button>
        </Tip>
      )}
    </div>
  )
}
