import { startThread } from './start-thread'
import { EditorView } from '@codemirror/view'
import { tinykeys } from 'tinykeys'
import { nextStep } from '../store/next-step'
import type { Surface } from '../store/surface-store'

// Spec section 12: one key per frequent action. Actions that change something
// take ⌘ (Ctrl off Mac), so a stray letter typed outside the box does nothing;
// moving around stays on bare keys. Shortcuts act only while the person is not
// typing (in the box ⌘E and ⌘I format text); Escape always closes one layer.
// ⌘M, ⌘H and ⌘N never reach a browser tab (the OS or browser takes them), hence
// ⌘⇧M, ⌘⇧H and ⌘⇧O.

const typing = (e: KeyboardEvent) => {
  const t = e.target as HTMLElement | null
  return (
    !!t &&
    (t.tagName === 'TEXTAREA' || t.tagName === 'INPUT' || t.isContentEditable)
  )
}

// Whether the box typed in is empty: a field, or a composer's editor (MarkdownInput).
const empty = (t: HTMLElement) =>
  t instanceof HTMLTextAreaElement || t instanceof HTMLInputElement
    ? t.value === ''
    : EditorView.findFromDOM(t)?.state.doc.length === 0

export function bindKeys(root: HTMLElement, surface: Surface): () => void {
  const plain = (fn: (e: KeyboardEvent) => void) => (e: KeyboardEvent) => {
    if (typing(e) || e.metaKey || e.ctrlKey || e.altKey) return
    const s = surface.get()
    if (s.palette || s.keysSheet) return
    e.preventDefault()
    fn(e)
  }
  // With ⌘ (tinykeys matches the modifiers): not while typing, nor under a sheet.
  const mod = (fn: (e: KeyboardEvent) => void) => (e: KeyboardEvent) => {
    if (typing(e) || e.altKey) return
    const s = surface.get()
    if (s.palette || s.keysSheet) return
    e.preventDefault()
    fn(e)
  }
  const openThread = () => {
    const sid = surface.get().loc.thread
    return sid ? surface.thread(sid) : undefined
  }
  const move = (by: number) => {
    const rows = [
      ...root.querySelectorAll<HTMLElement>(
        '[data-slot=surface-list] [data-nav]',
      ),
    ]
    if (!rows.length) return
    const at = rows.findIndex((r) => r.hasAttribute('data-sel'))
    const next =
      rows[
        Math.max(
          0,
          Math.min(
            rows.length - 1,
            at < 0 ? (by > 0 ? 0 : rows.length - 1) : at + by,
          ),
        )
      ]
    next.click()
    next.scrollIntoView({ block: 'nearest' })
  }
  const review = () => {
    const t = openThread()
    const r = t?.results.find((x) => x.type === 'pr' || x.type === 'changes')
    if (r) surface.openResult(r)
  }
  return tinykeys(
    window,
    {
      j: plain(() => move(1)),
      k: plain(() => move(-1)),
      '$mod+Shift+o': mod(() => startThread(surface)),
      '$mod+Shift+h': mod(() => surface.openHome()),
      '$mod+k': (e) => {
        e.preventDefault()
        surface.setPalette(!surface.get().palette)
      },
      // Find in the open thread, also while typing. With no thread or a review open, the browser's own find.
      '$mod+f': (e) => {
        const s = surface.get()
        if (!s.loc.thread || s.loc.result || s.palette || s.keysSheet) return
        // Asked for again from the bar: the browser's own.
        if (e.target instanceof Element && e.target.closest('[data-find-bar]')) return
        e.preventDefault()
        surface.openFind()
      },
      '$mod+r': mod(() => {
        const s = surface.get()
        const key = s.loc.thread ? `t:${s.loc.thread}` : 'new'
        root.querySelector<HTMLElement>(`[data-draft="${key}"]`)?.focus()
      }),
      '$mod+e': mod(() => {
        const s = surface.get()
        const t = openThread()
        if (!t || t.done) return
        const p = t.proposals.find((x) => x.type === 'done')
        if (p) surface.accept(p.id)
        else surface.done(t.id, s.loc.result ? { stay: true } : undefined)
        if (s.loc.result) surface.closeResult()
      }),
      // Done lands in the start box: ⌘Z in an empty box still takes "Undo" while it
      // is offered; in a box with text it stays the box's own undo.
      '$mod+z': (e) => {
        const box = e.target as HTMLElement
        if (
          typing(e) &&
          !e.altKey &&
          empty(box) &&
          surface.get().toasts.some((t) => t.undo)
        ) {
          e.preventDefault()
          void surface.undoLast()
        } else mod(() => void surface.undoLast())(e)
      },
      // Merge, while the thread offers it above the box (work 118, 189).
      '$mod+Shift+m': mod(() => {
        const t = openThread()
        const step = t && !t.done ? nextStep(t) : null
        if ((step?.kind === 'merge' || step?.kind === 'proposal') && step.pull) surface.merge(step.pull.id)
      }),
      Space: plain(() => {
        if (surface.get().loc.result) surface.closeResult()
        else review()
      }),
      '$mod+Shift+f': mod(() => {
        const s = surface.get()
        if (s.loc.result)
          surface.setReviewMode(s.reviewMode === 'full' ? 'summary' : 'full')
      }),
      // Inspect (work 026, 4.4): every thread, raw, on the open one.
      '$mod+i': mod(() => surface.host.inspect?.(surface.get().loc.thread)),
      '[': plain(() => surface.toggleList()),
      // The thread page's side column.
      ']': plain(() => surface.toggleSide()),
      'Shift+?': plain(() => surface.setKeysSheet(true)),
      Escape: (e) => {
        const s = surface.get()
        if (s.keysSheet) return surface.setKeysSheet(false)
        if (s.palette) return surface.setPalette(false)
        if (s.find) return surface.closeFind()
        if (typing(e)) return (e.target as HTMLElement).blur()
        if (s.loc.result) return surface.closeResult()
      },
      // Each handler decides about fields itself: ⌘K and Escape work while typing.
    },
    { ignore: (e) => e.repeat || e.isComposing },
  )
}
