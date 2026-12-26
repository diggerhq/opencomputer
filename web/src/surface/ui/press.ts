import type { MouseEvent } from 'react'
import { useIsPhone } from '../phone/context'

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
