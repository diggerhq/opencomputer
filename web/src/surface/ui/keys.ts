import { EditorView } from '@codemirror/view'
import { tinykeys } from 'tinykeys'
import { mergeable } from '../store/pulls'
import { detailsOf } from '../store/surface-state'
import type { Surface } from '../store/surface-store'

// Spec section 12: one key per frequent action. Letters act only while the
// person is not typing; Escape always closes one layer.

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
      n: plain(() => surface.openStart()),
      'Shift+N': plain(() => surface.startTrack()),
      '$mod+k': (e) => {
        e.preventDefault()
        surface.setPalette(!surface.get().palette)
      },
      r: plain(() => {
        const s = surface.get()
        const key = s.loc.thread
          ? `t:${s.loc.thread}`
          : s.loc.track
            ? `k:${s.loc.track}`
            : 'new'
        root.querySelector<HTMLElement>(`[data-draft="${key}"]`)?.focus()
      }),
      e: plain(() => {
        const s = surface.get()
        const t = openThread()
        if (!t || t.done) return
        const p = t.proposals.find((x) => x.type === 'done')
        if (p) surface.accept(p.id)
        else surface.done(t.id, s.loc.result ? { stay: true } : undefined)
        if (s.loc.result) surface.closeResult()
      }),
      // Done lands in the start box: Z in an empty box still takes "Undo Z" while it is offered.
      z: (e) => {
        const box = e.target as HTMLElement
        if (
          typing(e) &&
          !e.metaKey &&
          !e.ctrlKey &&
          !e.altKey &&
          empty(box) &&
          surface.get().toasts.some((t) => t.undo)
        ) {
          e.preventDefault()
          void surface.undoLast()
        } else plain(() => void surface.undoLast())(e)
      },
      // Merge, where the thread offers it: on its done suggestion (work 118).
      m: plain(() => {
        const t = openThread()
        if (!t || t.done || !t.proposals.some((x) => x.type === 'done')) return
        const pulls = t.results.filter(mergeable)
        if (pulls.length === 1) surface.merge(pulls[0].id)
      }),
      t: plain(() => {
        const t = openThread()
        if (t && !t.trackId && !t.done) surface.trackIt(t.id)
      }),
      Space: plain(() => {
        if (surface.get().loc.result) surface.closeResult()
        else review()
      }),
      // In a review, summary or full diff; else focus on the thread whose
      // details are in the side pane (work 155).
      f: plain(() => {
        const s = surface.get()
        if (s.loc.result)
          return surface.setReviewMode(
            s.reviewMode === 'full' ? 'summary' : 'full',
          )
        const sid = detailsOf(s)
        if (sid) surface.openThread(sid)
      }),
      '[': plain(() => surface.toggleList()),
      // The side pane: on the track page, or beside a thread of a track in focus.
      ']': plain(() => {
        const s = surface.get()
        if (s.loc.track || openThread()?.trackId) surface.toggleSide()
      }),
      'Shift+?': plain(() => surface.setKeysSheet(true)),
      Escape: (e) => {
        const s = surface.get()
        if (s.keysSheet) return surface.setKeysSheet(false)
        if (s.palette) return surface.setPalette(false)
        if (typing(e)) return (e.target as HTMLElement).blur()
        if (s.loc.result) return surface.closeResult()
        if (s.loc.thread) surface.unfocus()
      },
      // Each handler decides about fields itself: ⌘K and Escape work while typing.
    },
    { ignore: (e) => e.repeat || e.isComposing },
  )
}
