import type { ApiEvent, Bot, NeedRow, Pending, PendingAttachment, SettingsPatch, Storage } from '@opencomputer/sdk/computer'
import type { Host, Location } from '../host'
import type { Refusal } from './pulls'
import type { Rows } from './rows'
import type { OpenBlock } from './transcript'

// What the surface's store holds (spec 26.2): what the server last said, the
// person's unconfirmed writes replayed on top, and what is open on screen.

// What the server counts and the feed does not carry: the threads under Earlier.
// `earlier`: aged, not Done. `done`: Done. Top-level threads, not yet read by query.
export type Counts = { earlier: number; done: number }
// The side pane's width when nothing was dragged, and its bounds.
export const SIDE_WIDTH = 300
export const SIDE_MIN = 240
export type Theme = 'system' | 'light' | 'dark'

export interface Toast {
  // How long it stays, when not the usual time.
  ms?: number
  id: string
  text: string
  tone?: 'error'
  undo?: () => void
  // A way on from an error: "Add credits" on an out-of-credits refusal.
  action?: { label: string; run: () => void }
}

// What a bot's page shows above its line (store/above.ts): the bot's own log before it was a bot.
export interface Above {
  events: ApiEvent[]
  // Events exist before the first one held.
  hasEarlier: boolean
}

export interface Convo {
  // The end of the session's log: a window with no gaps (work 139).
  events: ApiEvent[]
  // Events exist before the first one held.
  hasEarlier: boolean
  // There is enough to draw: a viewport of rows, or all there is.
  loaded: boolean
  // Text still streaming; never stored (spec 26.4).
  open: OpenBlock | null
}

export type ListMode = 'mine' | 'team'

// What is kept across reloads, beside the rows.
export interface Kept {
  loc: Location
  listHidden: boolean
  // A thread page's side column: collapsed, and its dragged width.
  sideHidden: boolean
  sideWidth: number
  // Things opened in the list to show the threads under them: true open, false closed; unset, open while the open thread is in it.
  openThings: Record<string, boolean>
  // The finished threads folded under a thing in the list, shown.
  finishedOpen: Record<string, boolean>
  earlierOpen: boolean
  doneOpen: boolean
  // Threads whose summary above the box the person collapsed to one line, until they open it.
  summaryFolded: Record<string, true>
  drafts: Record<string, string>
  // Messages by the composer the host says the agent already read (a take-back refused as
  // too late) while the log has not shown it yet: they leave the dock for the conversation.
  readByAgent: Record<string, true>
  // The files attached in each composer, by draft key (work 126): ids of the
  // client's pending attachments. After a reload the ones it no longer holds
  // are dropped; the bytes do not survive one, so an unfinished upload is failed.
  draftAttachments: Record<string, string[]>
  // The session the start box's attachments were uploaded to (D8): made when
  // its first file is attached, and the one `start` then creates.
  startSession: string | null
  // The model and effort picked in home's box: they stay with its words until those are sent.
  startSettings: SettingsPatch
  // Home's box starts a thread only its owner can open (`access: owner`); unset, the whole organization can (work 221).
  startPersonal: boolean
  // The list shows the person's threads, or theirs and then their teammates' (work 221). Per device.
  listMode: ListMode
  theme: Theme
  reviewMode: 'summary' | 'full'
  // The thread's strip of image and page previews is folded away.
  previewsHidden: boolean
  // Receipts of messages sent elsewhere that the person dismissed, by op id.
  routesSeen: string[]
}

// What stands above the box of the thread the person lands in: this question, of several.
export type Landing = { need?: string }

/** An ask whose last answer was not taken. `over`: refused as it stood, so there is nothing left to answer. */
export interface RefusedAsk<Ask extends NeedRow = NeedRow> {
  ask: Ask
  why: string
  over: boolean
}

export interface State extends Kept {
  me: string
  // Storage has been read: what was seen before is on screen (R43).
  ready: boolean
  // The server's feed has been read whole since this page opened.
  synced: boolean
  status: 'connecting' | 'online' | 'offline'
  // The feed's rows, then those with Earlier's pages beneath and pending writes on top.
  base: Rows
  rows: Rows
  pending: Pending[]
  // Every file attached and not yet sent, with its upload's progress.
  attachments: PendingAttachment[]
  // The deployment has a store for files (the capabilities' `features.attachments`);
  // true until the server says otherwise. False: no paperclip, and a dropped
  // or pasted file is ignored.
  canAttach: boolean
  counts: Counts
  // By id: the bots the API was asked about (bot-calls.ts).
  bots: Record<string, Bot>
  // By need: what came of answering a published bot's ask here, which the feed says later or not at all.
  asks: Record<string, 'answered' | RefusedAsk>
  convos: Record<string, Convo>
  // By bot: what its page shows above the line, read so far (design 028 8.3).
  above: Record<string, Above>
  // The bot whose page shows what it did on its own, in place of the reader's conversation with it.
  own: string | null
  toasts: Toast[]
  // Why a result's pull request was not merged, and at which head: read with `refusalOf`, which drops it once the pull request moves (work 118).
  unmerged: Record<string, Refusal>
  palette: boolean
  keysSheet: boolean
  // Earlier's next page: unset before the first read, null when there is no more.
  earlierNext: string | null | undefined
  // The same, of the Done threads out of the snapshot.
  doneNext: string | null | undefined
  // Threads a link named that the server does not have (spec 26.2): shown as not found.
  missing: Record<string, true>
  // Threads a link named whose read failed otherwise (forbidden, server error):
  // shown as not opened, with Try again.
  unopened: Record<string, true>
  // The last arrival at a place in a thread: the page scrolls there and marks it, once per `n`.
  arrive: ({ sid: string; at: number | null; call: string | null; q: string | null; n: number } & Landing) | null
  // Finding in the open thread (work 193): the words; `n` moves when ⌘F asks for the bar again.
  find: { sid: string; q: string; n: number } | null
  // Home's box sends to this thing, not to a new thread.
  scope: string | null
  // Home's box starts a bot, not a plain thread.
  startBot: boolean
  // The device shown in a thread page's side column, in place of its sections: the page's id and the device's session.
  device: { page: string; sid: string } | null
  // The page whose side column shows its thing's Doc, in place of its sections.
  doc: string | null
  // The schedule shown in a thread page's side column, in place of its sections: the page's id and the schedule's.
  schedule: { page: string; id: string } | null
  // A build newer than this page's is on the server: the shell reloads at the next quiet moment.
  stale: boolean
}

export const KEPT: (keyof Kept)[] = [
  'loc',
  'listHidden',
  'sideHidden',
  'sideWidth',
  'openThings',
  'finishedOpen',
  'earlierOpen',
  'doneOpen',
  'summaryFolded',
  'drafts',
  'draftAttachments',
  'startSession',
  'startSettings',
  'startPersonal',
  'listMode',
  'theme',
  'reviewMode',
  'previewsHidden',
  'routesSeen',
]

export const NO_COUNTS: Counts = { earlier: 0, done: 0 }
export const EMPTY_CONVO: Convo = { events: [], hasEarlier: false, loaded: false, open: null }

export interface SurfaceOptions {
  host: Host
  storage: Storage
  // Where UI state is kept; localStorage in a browser.
  kept?: { get(): string | null; set(v: string): void }
  visible?: () => boolean
  focused?: () => boolean
  // Calls back when the network may be back: the browser is online again, or
  // the tab is shown. Default: those two events of the page.
  wake?: (cb: () => void) => () => void
}
