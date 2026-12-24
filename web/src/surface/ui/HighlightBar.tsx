import { useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { useSurface } from '../hooks'
import { Tip } from './Tip'

// PROTOTYPE (work 185): select a passage in a conversation and two actions appear on it.
// Look at this: the passage goes Elsewhere at once, with where it came from; the person stays here.
// Quote: the passage goes into this thread's box, for a few words first, then Send or Elsewhere.

type Sel = { text: string; top: number; bottom: number; left: number }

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
  return { text, top: b.top, bottom: b.bottom, left: b.left + b.width / 2 }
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
      t = setTimeout(() => setSel(read(sid)), 180)
    }
    const off = () => setSel(null)
    document.addEventListener('selectionchange', on)
    // The list scrolls under a fixed bar: hide it rather than chase the text.
    document.addEventListener('scroll', off, true)
    return () => {
      clearTimeout(t)
      document.removeEventListener('selectionchange', on)
      document.removeEventListener('scroll', off, true)
    }
  }, [sid])

  const look = (s: Sel) => {
    surface.elsewhere(sid, `Look at this:\n\n${quoted(s.text)}`, {
      passage: s.text,
    })
    getSelection()?.removeAllRanges()
    setSel(null)
  }
  const quote = (s: Sel) => {
    const key = `t:${sid}`
    const was = surface.store.getState().drafts[key] ?? ''
    surface.setDraft(key, `${quoted(s.text)}\n\n${was}`)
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
      if (k !== 'l' && k !== 'q' && k !== 'escape') return
      e.preventDefault()
      if (k === 'l') look(sel)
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
      aria-label="Act on the selected text"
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
    </div>
  )
}
