import { useMemo, useSyncExternalStore } from 'react'
import { flushSync } from 'react-dom'
import { atHome, type Location } from '../host'
import { useSurface } from '../hooks'
import type { Surface } from '../store/surface-store'

// Going into a thread, or a change to review, and coming back out move as a phone's screens do (work
// 195): it comes in from the right, over what was there, and leaves to the right. What is on screen is the store's
// place, one step behind while the browser takes its picture of the screen being left; nothing else
// about going places changes.

type Moving = Document & { startViewTransition?: (change: () => void) => { finished: Promise<void> } }

// The browser moved the screen itself before saying so (a swipe back, where it draws one).
let drawn = false
// The back arrow was pressed: the move that follows is the app's to draw.
let asked = 0
// The next move is at once: the keyboard is to come up within the same tap.
let still = false

if (typeof window !== 'undefined')
  addEventListener('popstate', (e) => {
    drawn = (e as PopStateEvent & { hasUAVisualTransition?: boolean }).hasUAVisualTransition === true
  })

/** Back, by the app's own arrow. */
export function goBack(surface: Surface) {
  asked = Date.now()
  surface.back()
}

/** A change of place shown within this call, with no move: what comes next needs the new screen there. */
export function atOnce(change: () => void) {
  still = true
  try {
    flushSync(change)
  } finally {
    still = false
  }
}

const calm = () => !!document.querySelector('.surface[data-keyboard]') || matchMedia('(prefers-reduced-motion: reduce)').matches

// From the list, slid in over the page, the page changes under it: the list going, or coming back, is the move.
const moveOf = (from: Location, to: Location) => {
  if (from.pane === 'threads' || to.pane === 'threads') return null
  if (!!to.result !== !!from.result) return to.result ? 'push' : 'pop'
  if (to.thread && to.thread === from.thread) return to.settings === from.settings ? null : to.settings ? 'push' : 'pop'
  return to.thread ? 'push' : from.thread ? 'pop' : atHome(to) !== atHome(from) ? (atHome(to) ? 'pop' : 'push') : null
}

function follow(surface: Surface) {
  const store = surface.store
  let shown = store.getState().loc
  // Where it is going: `shown` is behind it for as long as a move takes to begin.
  let to = shown
  return {
    get: () => shown,
    subscribe: (changed: () => void) => {
      const show = () => {
        shown = to
        changed()
      }
      const move = (dir: 'push' | 'pop', byBrowser: boolean) => {
        const doc = document as Moving
        const mine = Date.now() - asked < 1000
        asked = 0
        if (
          !doc.startViewTransition ||
          // Where the system draws the swipe back, the browser does not always say so.
          (byBrowser && !mine && (drawn || surface.host.backSwipe)) ||
          calm()
        )
          return show()
        const html = document.documentElement
        html.dataset.nav = dir
        const t = doc.startViewTransition(() => flushSync(show))
        void t.finished.finally(() => {
          if (shown === to) delete html.dataset.nav
        })
      }
      shown = to = store.getState().loc
      return store.subscribe((s) => {
        if (s.loc === to) return
        const dir = moveOf(to, s.loc)
        to = s.loc
        if (!dir || still) return show()
        // The store says where it is before it writes the address; the browser's back and forward
        // change the address first. Its own listeners have all run by the next task, `drawn` with them.
        const at = surface.host.location.get()
        if (at.thread === to.thread && at.result === to.result && at.settings === to.settings) setTimeout(() => move(dir, true))
        else move(dir, false)
      })
    },
  }
}

/** The place on screen. */
export function useShown(): Location {
  const surface = useSurface()
  const f = useMemo(() => follow(surface), [surface])
  return useSyncExternalStore(f.subscribe, f.get)
}
