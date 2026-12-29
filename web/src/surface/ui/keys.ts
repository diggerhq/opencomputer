import { startThread } from './start-thread'
import { EditorView } from '@codemirror/view'
import { tinykeys } from 'tinykeys'
import { nextStep } from '../store/next-step'
import { talkOf } from '../store/views'
import type { Surface } from '../store/surface-store'
import { forLife } from './thread-acts'

// Spec section 12: one key per frequent action. Actions that change something
// take ⌘ (Ctrl off Mac), so a stray letter typed outside the box does nothing;
// moving around stays on bare keys. Shortcuts act only while the person is not
// typing (in the box ⌘E and ⌘I format text); Escape always closes one layer.
// ⌘M, ⌘H and ⌘N never reach a browser tab (the OS or browser takes them), hence
// ⌘⇧M, ⌘⇧H and ⌘⇧O.

// The step offered above the box, which ⌘⇧M takes. None on a bot's page while the reader has no conversation with
// it, or while the bot's own turns are shown: no one acts in a bot's own thread, and no step is offered there.
export function stepOf(surface: Pick<Surface, 'get' | 'thread'>) {
  const sid = talkOf(surface.get())
  const t = sid ? surface.thread(sid) : undefined
  return t && !t.done && !t.bot ? nextStep(t) : null
}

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

// Keys that scroll. The browser does the scrolling, at its own pace and with key
// repeat; it only needs the focus where the reading is.
const READING = ['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End']

// The conversation, when nothing else has the keys: no field, control, menu or
// sheet. A row in the list keeps the focus after a click, and arrows mean
// nothing there, so from it they read too.
const conversation = (root: HTMLElement, surface: Surface): HTMLElement | null => {
  const s = surface.get()
  if (s.palette || s.keysSheet || s.loc.result) return null
  const at = document.activeElement
  if (at && at !== document.body && !at.closest('[data-slot=surface-list]')) return null
  return root.querySelector<HTMLElement>('[data-conversation]')
}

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
  // The thread the page talks in: on a bot's page the reader's conversation, whose step is the one above the box.
  const talkThread = () => {
    const sid = talkOf(surface.get())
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
    const t = talkThread()
    const r = t?.results.find((x) => x.type === 'pr' || x.type === 'changes')
    if (r) surface.openResult(r)
  }
  const read = () => conversation(root, surface)?.focus({ preventScroll: true })
  // To the box: the open thread's, or the start box on Home.
  const reply = () => {
    const s = surface.get()
    const key = s.loc.thread ? `t:${talkOf(s)}` : 'new'
    root.querySelector<HTMLElement>(`[data-draft="${key}"]`)?.focus()
  }
  return tinykeys(
    window,
    {
      ...Object.fromEntries(READING.map((k) => [k, read])),
      // From reading to answering.
      Enter: (e) => {
        const at = document.activeElement
        const sid = talkOf(surface.get())
        if (!sid || e.defaultPrevented) return
        if (at !== document.body && !at?.matches('[data-conversation]')) return
        if (at === document.body && !conversation(root, surface)) return
        const box = root.querySelector<HTMLElement>(`[data-draft="t:${sid}"]`)
        if (!box) return
        e.preventDefault()
        box.focus()
      },
      j: plain(() => move(1)),
      k: plain(() => move(-1)),
      '$mod+Shift+o': mod(() => startThread(surface)),
      '$mod+Shift+h': mod(() => surface.openHome()),
      '$mod+Shift+l': mod(() => {
        const sid = surface.get().loc.thread
        if (sid) surface.copyLink({ thread: sid })
      }),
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
      '$mod+r': mod(reply),
      '/': plain(reply),
      '$mod+e': mod(() => {
        const s = surface.get()
        const t = openThread()
        if (!t || t.done || t.shared) return
        // Asked first, by its page.
        if (forLife(t)) return document.querySelector<HTMLElement>('[data-thread-line] [data-done]')?.click()
        const p = t.proposals.find((x) => x.type === 'done')
        const opt = s.loc.result ? { stay: true } : undefined
        if (p) surface.accept(p.id, opt)
        else surface.done(t.id, opt)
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
        const step = stepOf(surface)
        if (step?.kind === 'merge') surface.merge(step.pull.id)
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
      '$mod+i': mod(() => surface.host.inspect?.(talkOf(surface.get()))),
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
        // A phone's pane, unless a dialog over it was what closed.
        if (s.loc.pane) return e.defaultPrevented ? undefined : surface.closePane()
        if (s.loc.result) return surface.closeResult()
      },
      // Each handler decides about fields itself: ⌘K and Escape work while typing.
    },
    { ignore: (e) => e.repeat || e.isComposing },
  )
}
