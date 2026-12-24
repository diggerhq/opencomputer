// The shell's bridge (spec section 42.3): every message that crosses between a
// page on oc://app/ and the main process. The preload carries them unchanged;
// the page-side Host (src/host) and the main process (src/main/ipc.ts) are the
// only two places that make or read them.

/**
 * The shell's side of this file, as a number: raise it when a page can rely on
 * something new here. Pages read it as `window.oc.host.api`; a UI bundle that
 * cannot do without says so in web/desktop-shell.json (work 186).
 */
export const SHELL_API = 1

export type Principal = { org: string; subject: string }

export type OpenTarget = { threadId?: string; trackId?: string; askId?: string; new?: boolean }

export type Notice = {
  threadId: string
  askId?: string
  title: string
  body: string
  choices?: { id: string; label: string }[]
}

export type BackupKind = 'queue' | 'drafts'

/** A socket frame. The main process reads `t`, `stream` and `session` to route, nothing else. */
export type Frame = { t: string; stream?: string; session?: string; [k: string]: unknown }

export type PageToMain =
  | { t: 'chan.send'; frame: Frame }
  | { t: 'subs'; streams: string[] }
  | { t: 'backup.write'; what: BackupKind; data: Uint8Array }
  | { t: 'backup.read'; what: BackupKind; id: string }
  | { t: 'open.external'; url: string }
  | { t: 'location'; path: string }
  | { t: 'badge'; count: number }
  | { t: 'notify'; n: Notice }
  // The surface has rendered: a new UI bundle works (work 186).
  | { t: 'ready' }
  // While true, the shell does not reload the page to update its UI.
  | { t: 'busy'; busy: boolean }
  // Not in the spec's table (build log, lane 5): the sign-in page and the
  // surface start and end a sign-in.
  | { t: 'signin' }
  | { t: 'signout' }

export type MainToPage =
  | { t: 'chan.frame'; frame: Frame }
  | { t: 'chan.state'; state: 'open' | 'closed' }
  | { t: 'backup.data'; id: string; data: Uint8Array | null }
  | { t: 'open'; target: OpenTarget }
  | { t: 'answer'; threadId: string; askId: string; choice: string }
  | { t: 'principal'; principal: Principal }
  | { t: 'signed-out' }
  // Not in the spec's table: a sign-in failed (the sign-in page shows why).
  | { t: 'signin.error'; message: string }

/** What the preload exposes as `window.oc`. */
export interface OcBridge {
  send(msg: PageToMain): void
  /** Messages that arrived before the first listener are delivered to it. Returns an unsubscribe. */
  on(cb: (msg: MainToPage) => void): () => void
  // `web`: the web app's origin (the edge), where pages such as billing and connections are opened in the browser.
  host: { platform: 'desktop'; api: number; principal: Principal | null; hotkey: string; web?: string }
}

export const IPC_TO_MAIN = 'oc:to-main'
export const IPC_TO_PAGE = 'oc:to-page'
export const IPC_PRINCIPAL = 'oc:principal'
export const IPC_WEB = 'oc:web'

/** The origin every app page lives on. */
export const APP_ORIGIN = 'oc://app'
