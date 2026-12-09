import { SIDE_MIN } from '../store/surface-state'

// Dragging a side pane's left edge (the track's, a thread's): the width
// follows the pointer on the element itself and is kept once the drag ends.

// The widest the pane is dragged: a share of the page, leaving the
// conversation at least 22rem (352px). The panes' class holds the same bounds.
const MAX = 0.6
const MAIN_MIN = 352

export function sideDrag(
  pane: React.RefObject<HTMLElement | null>,
  keep: (width: number) => void,
) {
  return (e: React.PointerEvent<HTMLDivElement>) => {
    const el = pane.current
    const row = el?.parentElement
    if (!el || !row || e.button !== 0) return
    e.preventDefault()
    const handle = e.currentTarget
    handle.setPointerCapture(e.pointerId)
    const right = row.getBoundingClientRect().right
    const max = Math.min(row.clientWidth * MAX, row.clientWidth - MAIN_MIN)
    let w = el.offsetWidth
    const move = (m: PointerEvent) => {
      w = Math.min(max, Math.max(SIDE_MIN, right - m.clientX))
      el.style.width = `${w}px`
    }
    const up = () => {
      handle.removeEventListener('pointermove', move)
      handle.removeEventListener('pointerup', up)
      handle.removeEventListener('pointercancel', up)
      keep(w)
    }
    handle.addEventListener('pointermove', move)
    handle.addEventListener('pointerup', up)
    handle.addEventListener('pointercancel', up)
  }
}
