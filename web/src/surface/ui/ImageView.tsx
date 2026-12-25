import {
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
} from 'react'
import { cn } from '@/lib/utils'

// An image that may be bigger than where it is shown: fitted at first, and
// when fitting shrank it, a click shows it at its real size, scrolled so the
// point clicked stays under the pointer; there it scrolls, or pans by
// dragging, and another click fits it again. A screenshot or a tall sheet is
// otherwise shrunk until it cannot be read, with no way closer.

export function ImageView({
  src,
  alt,
  className,
  fitClassName = 'max-h-full max-w-full',
}: {
  src: string
  alt: string
  // The box: it scrolls when the image is shown at its real size.
  className?: string
  // How big the fitted image may be.
  fitClassName?: string
}) {
  const box = useRef<HTMLDivElement>(null)
  const img = useRef<HTMLImageElement>(null)
  const [full, setFull] = useState(false)
  const [shrunk, setShrunk] = useState(false)
  // Where the click was: the point of the image (0..1) and of the window (px).
  const aim = useRef<{ fx: number; fy: number; x: number; y: number } | null>(
    null,
  )
  const drag = useRef<{
    x: number
    y: number
    left: number
    top: number
    moved: boolean
  } | null>(null)

  const measure = () => {
    const i = img.current
    if (!i) return
    setShrunk(
      i.naturalWidth > i.clientWidth + 1 ||
        i.naturalHeight > i.clientHeight + 1,
    )
  }
  // At its real size it is not shrunk: only the fitted image is measured.
  useLayoutEffect(() => {
    const i = img.current
    if (full || !i || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(measure)
    ro.observe(i)
    return () => ro.disconnect()
  }, [full])

  useLayoutEffect(() => {
    const b = box.current
    const i = img.current
    const a = aim.current
    if (!b || !i) return
    if (full && a) {
      const r = i.getBoundingClientRect()
      b.scrollLeft += r.left + a.fx * r.width - a.x
      b.scrollTop += r.top + a.fy * r.height - a.y
    }
    aim.current = null
  }, [full])

  const toggle = (e: MouseEvent) => {
    if (drag.current?.moved) return
    if (full) return setFull(false)
    if (!shrunk || !img.current) return
    const r = img.current.getBoundingClientRect()
    aim.current = {
      fx: clamp((e.clientX - r.left) / r.width),
      fy: clamp((e.clientY - r.top) / r.height),
      x: e.clientX,
      y: e.clientY,
    }
    setFull(true)
  }

  // A mouse drags the picture; touch scrolls the box as it does anyway.
  const down = (e: PointerEvent) => {
    drag.current = null
    if (!full || e.pointerType !== 'mouse' || e.button !== 0 || !box.current)
      return
    // On a scrollbar: the browser's to drag.
    const br = box.current.getBoundingClientRect()
    if (
      e.clientX - br.left >= box.current.clientWidth ||
      e.clientY - br.top >= box.current.clientHeight
    )
      return
    e.preventDefault()
    drag.current = {
      x: e.clientX,
      y: e.clientY,
      left: box.current.scrollLeft,
      top: box.current.scrollTop,
      moved: false,
    }
    e.currentTarget.setPointerCapture(e.pointerId)
  }
  const move = (e: PointerEvent) => {
    const d = drag.current
    const b = box.current
    if (!d || !b || !e.currentTarget.hasPointerCapture(e.pointerId)) return
    const dx = e.clientX - d.x
    const dy = e.clientY - d.y
    if (Math.abs(dx) + Math.abs(dy) > 4) d.moved = true
    b.scrollLeft = d.left - dx
    b.scrollTop = d.top - dy
  }

  const zoomable = full || shrunk
  return (
    // The box takes the clicks: it is what scrolls, and an image may not be a button.
    <div
      ref={box}
      className={cn(
        'focus-visible:focus-ring flex overflow-auto overscroll-contain outline-none',
        full && 'cursor-grab active:cursor-grabbing',
        !full && shrunk && 'cursor-zoom-in',
        className,
      )}
      {...(zoomable && {
        role: 'button',
        tabIndex: 0,
        'aria-label': full ? `Fit ${alt}` : `Show ${alt} at full size`,
        title: full ? 'Click to fit' : 'Click to see full size',
        onClick: toggle,
        onPointerDown: down,
        onPointerMove: move,
        onKeyDown: (e: KeyboardEvent) => {
          if (e.key !== 'Enter' && e.key !== ' ') return
          e.preventDefault()
          // Space is also the app's key for closing the result (keys.ts).
          e.stopPropagation()
          setFull(!full)
        },
      })}
    >
      {/* m-auto, not centring on the box, so a big image scrolls from its edge. */}
      <img
        ref={img}
        src={src}
        alt={alt}
        draggable={false}
        onLoad={full ? undefined : measure}
        className={cn(
          'm-auto flex-none select-none',
          full ? 'max-w-none' : cn(fitClassName, 'object-contain'),
        )}
      />
    </div>
  )
}

const clamp = (n: number) => Math.min(1, Math.max(0, n))
