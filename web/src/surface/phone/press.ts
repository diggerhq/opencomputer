// The app's own small button on a phone (work 195): it hugs its label, wraps a long one, and is
// pressed at a thumb's size though it is drawn smaller.
export const ACT =
  'relative h-auto min-h-8 max-w-full rounded-lg px-3 py-1.5 text-left text-meta leading-5 whitespace-normal after:absolute after:-inset-y-1.5 after:inset-x-0'

/** The one of them most likely wanted: a tint of the ink, on a page as on a pane. */
export const LEAD = 'rounded-2xl bg-foreground/10 text-strong font-medium shadow-none active:bg-foreground/20'

/** The others beside it. */
export const REST = 'rounded-2xl bg-foreground/5 text-foreground font-normal shadow-none active:bg-foreground/12'

/** The small knock a phone gives when something was taken: where the browser has it. */
export const tick = () => void navigator.vibrate?.(8)
