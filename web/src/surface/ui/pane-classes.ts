import { cn } from '@/lib/utils'

// The class strings the panes share: top bars, columns, composers, blocks.

// The Mac app has no title bar: the top bars drag the window (spec 24), and
// what can be clicked in them does not.
export const DRAG =
  'in-data-[platform=desktop]:[-webkit-app-region:drag] in-data-[platform=desktop]:[&_:is(button,a,input,[role=group])]:[-webkit-app-region:no-drag]'

// A pane's top bar.
export const HD = cn(
  'flex h-12 flex-none items-center gap-2 pr-2 pl-4 whitespace-nowrap select-none',
  DRAG,
)
// The bar at the window's left edge leaves room for the list's button and search while the list is hidden.
export const LEFT = 'in-data-[list=hidden]:pl-22.5'

// A pane's column, which keeps its width while the pane animates.
export const IN =
  'flex h-full min-w-0 flex-col phone:max-w-full sm:min-w-[340px]'
// The conversation's measure, 45rem (max-w-180), centered in the pane with at
// least 1rem either side. As padding on a scroll area it holds the content;
// as margin it places a composer under it.
export const MEASURE = 'px-[max(1rem,calc(50%-22.5rem))]'
// A page in home's place (Bots, Scheduled), down the pane; on a phone it is as wide as the screen.
export const PLACE =
  'flex min-h-0 flex-1 flex-col overflow-y-auto pt-[max(8vh,2rem)] pb-6 phone:pt-1 phone:pb-[max(1.5rem,env(safe-area-inset-bottom))]'
// A pane's composer, on the conversation's measure.
export const COMPOSER =
  'mx-[max(1rem,calc(50%-22.5rem))] mt-2 mb-[max(1rem,env(safe-area-inset-bottom))]'
// What stands under a thread's composer: the line of the thread's own actions, which holds the pane's foot instead.
export const UNDER =
  '@container text-muted-foreground text-meta mx-[max(1rem,calc(50%-22.5rem))] mt-1 mb-[max(0.375rem,env(safe-area-inset-bottom))] flex min-h-8 flex-none items-center gap-0.5 px-1 whitespace-nowrap select-none'
// A block in a conversation: a proposal or an ask, with its buttons.
export const BLOCK = 'bg-card max-w-140 rounded-lg border px-4 py-3'
export const ACTS = 'mt-3 flex flex-wrap items-center gap-2'
// What stands over the text in the composer's frame. The frame is padded for the input; this fills it to the edges.
export const TRAY =
  'bg-[color-mix(in_oklab,var(--card),var(--foreground)_2.5%)] text-reading @container relative -mx-1.5 -mt-1.5 rounded-t-xl border-b'
// A side column's row, and the label over a section of them.
export const SIDE_HEAD = 'text-muted-foreground px-2 pt-3 pb-1 text-xs font-medium phone:text-meta'
export const SIDE_ROW =
  'hover:bg-row-hover focus-visible:bg-row-hover flex min-h-8 w-full min-w-0 items-center gap-2 rounded-md px-2 py-1 text-left text-sm outline-none phone:min-h-11 phone:active:bg-row-hover'
