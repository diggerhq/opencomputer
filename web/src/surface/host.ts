import type {
  Channel,
  Principal,
  UploadRequest,
} from '@opencomputer/sdk/computer'

// What the surface is given by whatever it runs in (spec section 25). The web
// tab, the Mac app and the phone app (work 195) differ only behind this.

export type Pane = 'threads' | 'side' | 'search'

export type Location = {
  thread: string | null
  // An old `/k/<trk>` link (design 026 5.10): resolved to the thread the track became, by its `wasTrack`.
  track: string | null
  // Where in the thread to land (`?at=<seq>`, and `?call=<id>` when known): scrolled to and marked.
  at: number | null
  call: string | null
  // The passage of that message (`&q=<its words>`, work 194), shown once on arrival.
  q: string | null
  // The result open over the main area (S9, S10).
  result: string | null
  // Home with its box focused (`/new`).
  start: boolean
  // The person's schedules (`/scheduled`, design 027 4.3), in home's place.
  scheduled: boolean
  // The thread is a bot, and its Settings (or About, to one it is not theirs) are open in place of its chat.
  settings: boolean
  // The bots a person has and may talk to (`/bots`, design 033 3), in home's place.
  bots: boolean
  // On a phone, what is over the place: the list of threads, what is in the open one, or search (`?pane=`).
  pane: Pane | null
}

// A newer desktop app than the one running: a restart installs it, or, for an
// install that cannot update itself, there is one to download. `behind` is
// how many releases were missed, where the shell knows.
export type AppUpdate = {
  version: string
  by: 'restart' | 'download'
  behind: number | null
}

// One of the member's orgs; `current` is the one the surface is in.
export type OrgChoice = {
  id: string
  name: string
  personal: boolean
  current: boolean
}

export interface Host {
  platform: 'web' | 'desktop' | 'mobile'
  // Recorded data, not a live account (`?fake`, VITE_PREVIEW): a demo to
  // look at, so the tab title stays plain.
  demo?: boolean
  principal: Principal
  // The person's name, where the host knows it.
  name?: string
  // The system-wide shortcut to the start box, as the host names it (desktop only).
  hotkey?: string
  api: {
    fetch(path: string, init?: RequestInit): Promise<Response>
    // An attachment's bytes to their signed URL, with progress (work 126, K3):
    // XMLHttpRequest in a browser, where `fetch` reports none. `url` is
    // absolute, on whatever host the server named, and is its own authority:
    // no credential goes with it. Without this the client uses `fetch`.
    uploadTo?(url: string, req: UploadRequest): Promise<Response>
  }
  connect(): Channel
  notify(n: {
    threadId: string
    askId?: string
    title: string
    body: string
    choices?: { id: string; label: string }[]
  }): void
  badge(count: number): void
  // The surface has rendered (desktop only): the shell goes back to the
  // bundle before a new one that never says so (work 186).
  ready?(): void
  // Whether a reload would lose something, an upload under way (desktop only):
  // the shell reloads the page to update it, and waits while it would.
  busy?(busy: boolean): void
  openExternal(url: string): void
  // Ends the session, where the host owns it (desktop only; the web tab's
  // account menu signs out there).
  signOut?(): void
  // The app's own update (desktop only, shell API 2; an older shell never
  // calls back): `on` tells the listener what is there now and each change,
  // `install` restarts into it.
  appUpdate?: {
    on(cb: (u: AppUpdate | null) => void): () => void
    install(): void
  }
  // The member's orgs, moving to another, and the web app's pages, where the
  // host owns the session and the dashboard is elsewhere (desktop, shell API 3).
  account?: {
    // Null when they could not be read.
    orgs(): Promise<OrgChoice[] | null>
    // The host reloads the surface as the new principal; rejects with why it did not.
    switchOrg(org: string): Promise<void>
    // A page of the web app (`/settings`), opened on the org the app is in.
    web(path: string): string
  }
  // Where the person adds credits, where the host has such a page.
  billing?: string
  // Where the organization connects its own model keys and subscriptions (its
  // fallbacks, work 164), where the host has such a page.
  connections?: string
  // The organization's name, where the host holds it from the start.
  orgName?: string
  // The organization's name and members, and whether the reader is an admin of it, where the host can read them; null when it could not.
  people?(): Promise<{ org: string; admin: boolean; members: { id: string; name: string }[] } | null>
  onOpen(
    cb: (target: {
      threadId?: string
      trackId?: string
      askId?: string
      // The hotkey and File > New Thread: the start box.
      new?: boolean
    }) => void,
  ): void
  // A button pressed on a permission's notification (desktop only).
  onAnswer?(
    cb: (a: { threadId: string; askId: string; choice: string }) => void,
  ): void
  backup?: {
    read(what: 'queue' | 'drafts'): Promise<Uint8Array | null>
    write(what: 'queue' | 'drafts', v: Uint8Array): Promise<void>
  }
  // The small knock a phone gives when something was taken, where it can.
  tick?(): void
  // Whether the system goes back itself when a finger is drawn from the screen's edge, and draws that move.
  backSwipe?: boolean
  // The address of a thread or track to paste elsewhere: the web tab's URL,
  // which opens only for someone who could open it anyway. The Mac and phone
  // apps give the web app's address, since their own open nowhere else.
  link?(loc: Location): string
  // Opens Inspect (work 026, 4.4), on a thread when one is given, at the call
  // or the event named: the web tab's own page. None in the Mac app.
  inspect?(
    threadId: string | null,
    at?: { seq?: number | null; call?: string | null },
  ): void
  // The shell's own build (web only): whether the server now serves a newer one, and loading it.
  build?: {
    newer(): Promise<boolean>
    reload(): void
  }
  // Where the host keeps what is open: the URL on the web.
  location: {
    get(): Location
    set(loc: Location, o?: { replace?: boolean }): void
    onChange(cb: (loc: Location) => void): () => void
    // One step back in the host's own history, when it keeps one (the browser's): false when there is none.
    back?(): boolean
  }
}

export const NOWHERE: Location = {
  thread: null,
  track: null,
  at: null,
  call: null,
  q: null,
  result: null,
  start: false,
  scheduled: false,
  settings: false,
  bots: false,
  pane: null,
}

/** Home itself, rather than a thread or a page in its place. */
export const atHome = (l: Location): boolean => !l.thread && !l.scheduled && !l.bots
