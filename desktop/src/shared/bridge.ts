// The shell's bridge (spec section 42.3): every message that crosses between a
// page on oc://app/ and the main process. The preload carries them unchanged;
// the page-side Host (src/host) and the main process (src/main/ipc.ts) are the
// only two places that make or read them.

/**
 * The shell's side of this file, as a number: raise it when a page can rely on
 * something new here. Pages read it as `window.oc.host.api`; a UI bundle that
 * cannot do without says so in web/desktop-shell.json (work 186).
 */
export const SHELL_API = 3

export type Principal = { org: string; subject: string }

/** One of the member's orgs; `current` is the one the app is signed in to. */
export type OrgChoice = { id: string; name: string; personal: boolean; current: boolean }

export type OpenTarget = { threadId?: string; trackId?: string; askId?: string; new?: boolean }

export type Notice = {
  threadId: string
  askId?: string
  title: string
  body: string
  choices?: { id: string; label: string }[]
}

/**
 * A newer app than the one running: downloaded, and a restart installs it; or,
 * for an install that cannot update itself, there to download. `behind` is how
 * many releases this one has missed, where the shell knows.
 */
export type AppUpdate = { version: string; by: 'restart' | 'download'; behind: number | null }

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
  // Shell API 2: install the update the page was told of.
  | { t: 'update.install' }
  // Shell API 3: the member's orgs (answered with `orgs`), and moving the app to one.
  | { t: 'orgs.read'; id: string }
  | { t: 'org.switch'; org: string }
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
  // Shell API 2: told when a page loads, if there is one, and whenever it changes.
  | { t: 'update'; update: AppUpdate | null }
  // Shell API 3: null when the edge could not be asked. A switch that works
  // reloads the page as the new principal; one that fails says why.
  | { t: 'orgs'; id: string; orgs: OrgChoice[] | null }
  | { t: 'org.error'; message: string }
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
