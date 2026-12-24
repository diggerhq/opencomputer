// The app's own updates (spec section 24.1): electron-updater, from the feed
// on the edge (UPDATE_URL, compiled in), on the channel the version names:
// `0.2.0-beta.1` follows `beta-*.yml`, which stable releases also write, and
// `0.2.0` follows `latest*.yml`.
//
// Only a packaged app updates, and macOS takes an update only into a build
// signed with a Developer ID. On Windows the NSIS install updates itself; on
// Linux only an AppImage does: a .deb is the package manager's to update.
//
// Nobody has to do anything for it (work 186): the app checks at launch and
// every hour, downloads in the background, and restarts into the new version
// by itself once no one is using it. Until then the page shows that it is
// ready, with a button; quitting installs it too. "Check for Updates…" says
// what happened, whatever it was.
//
// This file imports nothing of Electron's, so the tests drive it with a fake updater.

export type UpdateState =
  | { kind: 'idle' }
  | { kind: 'checking' }
  | { kind: 'downloading'; version: string }
  | { kind: 'ready'; version: string }
  | { kind: 'error'; message: string }
  | { kind: 'unsupported'; reason: string }

/** The part of electron-updater's `autoUpdater` this uses. */
export interface Updater {
  on(event: 'checking-for-update' | 'update-not-available', cb: () => void): unknown
  on(event: 'update-available' | 'update-downloaded', cb: (info: { version: string }) => void): unknown
  on(event: 'error', cb: (err: Error) => void): unknown
  checkForUpdates(): Promise<unknown>
  quitAndInstall(isSilent: boolean, isForceRunAfter: boolean): void
}

export interface UpdateHooks {
  changed(state: UpdateState): void
  /** Whether a restart now would go unnoticed and lose nothing. */
  unattended(): boolean
  /**
   * Before a restart nobody asked for. False: it was tried for this version
   * already and the app came back as it was, so it is left to the person.
   */
  mayRestart(version: string): boolean
  /** Answers "Check for Updates…". */
  tell(m: { title: string; detail: string; restart?: boolean }): void
}

export type UpdateTimes = { tick: number; check: number; settle: number }
export const UPDATE_TIMES: UpdateTimes = {
  tick: 30_000,
  check: 60 * 60_000,
  /** From downloaded to the first restart by itself: on a Mac the system still takes the file over. */
  settle: 60_000,
}

/** The feed's channel for a version: its prerelease tag (`beta` in `0.2.0-beta.1`), else `latest`. */
export function channelOf(version: string): string {
  const m = /^\d+\.\d+\.\d+-([0-9A-Za-z-]+)/.exec(version)
  return m ? m[1].toLowerCase() : 'latest'
}

/** The menu item's label and whether it can be clicked. */
export function menuLabel(state: UpdateState): { label: string; enabled: boolean } {
  switch (state.kind) {
    case 'checking':
      return { label: 'Checking for Updates…', enabled: false }
    case 'downloading':
      return { label: 'Downloading Update…', enabled: false }
    case 'ready':
      return { label: `Restart to Update to ${state.version}`, enabled: true }
    default:
      return { label: 'Check for Updates…', enabled: true }
  }
}

const LATER = 'Restart now to update. Otherwise it installs when you’re away, or the next time you quit.'

export class Updates {
  state: UpdateState
  /** Set by "Check for Updates…" until the check's outcome is told. */
  private asked = false
  private checkedAt = 0
  private readyAt = 0
  private restarting = false

  constructor(
    private readonly updater: Updater | null,
    private readonly current: string,
    private readonly hooks: UpdateHooks,
    unsupported?: string,
    private readonly t: UpdateTimes = UPDATE_TIMES,
  ) {
    this.state = unsupported || !updater ? { kind: 'unsupported', reason: unsupported ?? 'This build does not update itself.' } : { kind: 'idle' }
    if (!updater || unsupported) return
    updater.on('checking-for-update', () => this.set({ kind: 'checking' }))
    updater.on('update-not-available', () => {
      this.set({ kind: 'idle' })
      this.answer({ title: 'You’re up to date', detail: `OpenComputer ${this.current} is the latest version.` })
    })
    updater.on('update-available', (info) => {
      this.set({ kind: 'downloading', version: info.version })
      this.answer({ title: `Downloading OpenComputer ${info.version}`, detail: 'It downloads in the background, and installs when you’re away or restart.' })
    })
    updater.on('update-downloaded', (info) => {
      this.readyAt = Date.now()
      this.set({ kind: 'ready', version: info.version })
      this.answer({ title: `OpenComputer ${info.version} is ready`, detail: LATER, restart: true })
    })
    updater.on('error', (err) => {
      // A failed background check stays quiet, and the app runs as it is.
      this.restarting = false
      this.set({ kind: 'error', message: err.message })
      this.answer({ title: 'Couldn’t check for updates', detail: firstLine(err.message) })
    })
  }

  /** A check. `manual`: from the menu, so its outcome is told whatever it is. */
  check(manual = false): void {
    if (this.state.kind === 'unsupported') {
      if (manual) this.hooks.tell({ title: 'Updates', detail: `${this.state.reason}\n\nYou have OpenComputer ${this.current}.` })
      return
    }
    if (this.state.kind === 'ready') {
      if (manual) this.hooks.tell({ title: `OpenComputer ${this.state.version} is ready`, detail: LATER, restart: true })
      return
    }
    if (this.state.kind === 'downloading') {
      if (manual) this.hooks.tell({ title: `Downloading OpenComputer ${this.state.version}`, detail: 'It downloads in the background, and installs when you’re away or restart.' })
      return
    }
    if (this.state.kind === 'checking') {
      // Already under way: its outcome is told when it comes.
      if (manual) this.asked = true
      return
    }
    this.asked = manual
    this.checkedAt = Date.now()
    void this.updater!.checkForUpdates().catch(() => {
      // The 'error' event carries it.
    })
  }

  start(): void {
    if (this.state.kind === 'unsupported') return
    this.check()
    setInterval(() => this.tick(), this.t.tick)
  }

  /** By the clock, not a long timer, so a computer that slept checks when it wakes. */
  tick(): void {
    const now = Date.now()
    if (this.state.kind === 'ready') {
      if (!this.restarting && now - this.readyAt >= this.t.settle && this.hooks.unattended() && this.hooks.mayRestart(this.state.version)) this.restart()
    } else if (now - this.checkedAt >= this.t.check) this.check()
  }

  /** Restarts into the downloaded update, if there is one. */
  restart(): void {
    if (this.state.kind !== 'ready' || this.restarting) return
    this.restarting = true
    // Without the installer's window on Windows, and running again after.
    this.updater!.quitAndInstall(true, true)
  }

  private set(state: UpdateState): void {
    this.state = state
    this.hooks.changed(state)
  }

  /** Tells the outcome of a check someone asked for. */
  private answer(m: { title: string; detail: string; restart?: boolean }): void {
    if (!this.asked) return
    this.asked = false
    this.hooks.tell(m)
  }
}

function firstLine(s: string): string {
  const line = s.split('\n')[0].trim()
  return line.length > 200 ? `${line.slice(0, 200)}…` : line || 'Unknown error'
}
