import { useEffect, useRef, useState } from 'react'

// Streamed text, revealed at a steady pace instead of in the bursts the
// network delivers it in. Each frame shows a share of what is still hidden,
// enough that the display is never more than about CATCH_UP_MS behind, and at
// least a few characters, so a slow stream still moves. Whole text (a message
// that has finished, a hidden tab, reduced motion) is shown at once.

/** How far behind the source the reveal may fall, at most. */
export const CATCH_UP_MS = 320
/** Characters per second a small backlog is revealed at, at least. */
export const MIN_CPS = 90
/** How often the shown text changes: the markdown is parsed again each time. */
export const STEP_MS = 32

/** How many characters to show after `dt` ms, from `shown` toward `target`. */
export function advance(text: string, shown: number, dt: number): number {
  const target = text.length
  if (shown >= target) return target
  const backlog = target - shown
  const step = Math.max((MIN_CPS * dt) / 1000, (backlog * dt) / CATCH_UP_MS)
  let next = Math.min(target, shown + Math.max(1, Math.ceil(step)))
  // Never split a surrogate pair (an emoji shown as half of itself).
  const code = text.charCodeAt(next - 1)
  if (next < target && code >= 0xd800 && code <= 0xdbff) next++
  return next
}

// Chinese and Japanese set no spaces: a word may end after any character.
const WORD_END = /[\s\u3000-\u30ff\u3400-\u9fff\uff00-\uffef]/
/** The longest run held back as one word: a URL or a hash longer than this is shown as it comes. */
export const LONGEST_WORD = 40
/** Text that stops for this long is shown to its end, even inside a word. */
export const PAUSE_MS = 400

/** Where the last whole word at or before `shown` ends, so no word is seen half written. */
export function wholeWords(text: string, shown: number): number {
  for (let i = shown; i > 0 && shown - i < LONGEST_WORD; i--)
    if (WORD_END.test(text[i - 1])) return i
  return shown < LONGEST_WORD ? 0 : shown
}

/** Where a reveal starts: a short stream from the start, a long one (opened mid-stream) as it is. */
export function startAt(text: string, streaming: boolean): number {
  return streaming && text.length <= 240 ? 0 : text.length
}

function reducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false)
  )
}

/** `text`, as much of it as has been revealed so far. */
export function useRevealedText(text: string, streaming: boolean): string {
  const [shown, setShown] = useState(() =>
    reducedMotion() ? text.length : startAt(text, streaming),
  )
  // Where the frame loop is, between renders (it draws only every STEP_MS).
  const at = useRef(shown)
  // What a pause has shown to its end already: never taken back.
  const [paused, setPaused] = useState(0)

  const instant =
    !streaming ||
    reducedMotion() ||
    (typeof document !== 'undefined' && document.hidden) ||
    // Text that is not the shown text grown (rewritten): no reveal to continue.
    shown > text.length

  useEffect(() => {
    // Shown whole (the render returns all of it); the state catches up, so a
    // stream that goes on (the tab shown again) continues from the end.
    if (instant) {
      at.current = text.length
      // A timer, not a frame: frames do not run in a hidden tab.
      const t = setTimeout(() => setShown(text.length))
      return () => clearTimeout(t)
    }
    if (at.current >= text.length) return
    let raf = 0
    let last = performance.now()
    let drawn = last
    const tick = (now: number) => {
      at.current = document.hidden
        ? text.length
        : advance(text, at.current, now - last)
      last = now
      if (at.current >= text.length) return setShown(text.length)
      raf = requestAnimationFrame(tick)
      // The markdown is parsed again on each change: no more than every STEP_MS.
      if (now - drawn >= STEP_MS) {
        drawn = now
        setShown(at.current)
      }
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [text, instant])

  useEffect(() => {
    if (instant) return
    const t = setTimeout(() => setPaused(text.length), PAUSE_MS)
    return () => clearTimeout(t)
  }, [text, instant])

  if (instant) return text
  return text.slice(0, Math.max(Math.min(paused, shown), wholeWords(text, shown)))
}

/** A message this new when first drawn arrived while the thread was open: it fades in. */
export const FRESH_MS = 8000

export function isFresh(at: string, now = Date.now()): boolean {
  const t = Date.parse(at)
  return Number.isFinite(t) && now - t < FRESH_MS
}
