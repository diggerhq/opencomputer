import type { MouseEvent } from 'react'
import { useIsPhone } from '../phone/context'

// The app's own small button on a phone (work 195): it hugs its label, wraps a long one, and is
// pressed at a thumb's size though it is drawn smaller.
export const ACT =
  'relative h-auto min-h-8 max-w-full rounded-lg px-3 py-1.5 text-left text-meta leading-5 whitespace-normal after:absolute after:-inset-y-1.5 after:inset-x-0'

/** The one of them most likely wanted: a tint of the ink, on a page as on a pane. */
export const LEAD = 'rounded-2xl bg-foreground/10 text-strong font-medium shadow-none active:bg-foreground/20'

/** The others beside it. */
export const REST = 'rounded-2xl bg-foreground/5 text-foreground font-normal shadow-none active:bg-foreground/12'

const BOUNCE_MS = 500
let last = -Infinity

/**
 * For what a phone's button does at once: of two taps as close as a thumb's bounce, only the first counts.
 * The first often puts something else under the second: Send becomes Stop, Merge becomes Done, and an
 * answered question the next one.
 */
export function once(run: () => void) {
  const now = performance.now()
  if (now - last < BOUNCE_MS) return
  last = now
  run()
}

const atOnce = (run: () => void) => run()

/** `once` on a phone, and just the act elsewhere: for every `<Button size="choice">`. */
export const usePress = () => (useIsPhone() ? once : atOnce)

/** For what is pressed in or over the box: the caret, and with it a phone's keyboard, stays where it is. */
export const keepFocus = (e: MouseEvent) => e.preventDefault()
