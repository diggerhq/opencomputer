// The app's own updates (spec section 24.1): electron-updater, from the feed
// on the edge (UPDATE_URL, compiled in), on the channel the version names:
// `0.2.0-beta.1` follows `beta-*.yml`, which stable releases also write, and
// `0.2.0` follows `latest*.yml`.
//
// Only a packaged app updates, and macOS takes an update only into a build
// signed with a Developer ID. On Windows the NSIS install updates itself; on
// Linux only an AppImage does: a .deb is the package manager's to update.
//
// The app checks at launch and every hour and downloads in the background
// (work 186). The page then shows that it is ready, with a button that
// restarts into it; quitting installs it too. It never restarts unasked.
// "Check for Updates…" says what happened, whatever it was.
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
  /** Answers "Check for Updates…". */
  tell(m: { title: string; detail: string; restart?: boolean }): void
  /** Keeps, across launches, the version that installs at the next quit (null: none). */
  remember?(version: string | null): void
  /** Called just before quitting to install `version`. */
  restarting?(version: string): void
}

export type UpdateTimes = { tick: number; check: number }
export const UPDATE_TIMES: UpdateTimes = { tick: 30_000, check: 60 * 60_000 }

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

const LATER = 'Restart now to update. Otherwise it installs the next time you quit.'

// On the Mac, ShipIt installs only once every copy of the app has quit, and
// gives up if one is open again before it starts ("App Still Running"):
// someone who clicks the Dock icon while it installs keeps the old version,
// with nothing to say so. The version a quit should have installed is kept,
// so the next launch can tell (work 186).
const MISSED = (v: string) => ({
  title: `OpenComputer ${v} didn’t install`,
  detail: 'It installs while the app is closed, and the app was opened again before it finished. Restart now; it opens again by itself once the update is in.',
  restart: true,
})

export class Updates {
  state: UpdateState
  /** Set by "Check for Updates…" until the check's outcome is told. */
  private asked = false
  private checkedAt = 0
  private restarting = false
  /** A version an earlier quit should have installed and did not. */
  private missed: string | null = null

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
      this.answer({ title: `Downloading OpenComputer ${info.version}`, detail: 'It downloads in the background, and installs when you restart or quit.' })
    })
    updater.on('update-downloaded', (info) => {
      this.set({ kind: 'ready', version: info.version })
      this.hooks.remember?.(info.version)
      if (this.missed) {
        // Said once, whether or not a check was asked for.
        this.missed = null
        this.asked = false
        this.hooks.tell(MISSED(info.version))
        return
      }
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
      if (manual) this.hooks.tell({ title: `Downloading OpenComputer ${this.state.version}`, detail: 'It downloads in the background, and installs when you restart or quit.' })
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

  /**
   * At launch, with the version the last run left to install at quit: if this
   * is still older, the install did not happen, and the update, once
   * downloaded again, says so.
   */
  lastPending(version: string | null): void {
    if (this.state.kind === 'unsupported' || !version) return
    if (newer(version, this.current)) this.missed = version
    else this.hooks.remember?.(null)
  }

  start(): void {
    if (this.state.kind === 'unsupported') return
    this.check()
    setInterval(() => this.tick(), this.t.tick)
  }

  /** By the clock, not a long timer, so a computer that slept checks when it wakes. */
  tick(): void {
    if (Date.now() - this.checkedAt >= this.t.check) this.check()
  }

  /** Restarts into the downloaded update, if there is one. */
  restart(): void {
    if (this.state.kind !== 'ready' || this.restarting) return
    this.restarting = true
    this.hooks.restarting?.(this.state.version)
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

/** How long after "Restart to Update" a launch still counts as landing mid-install. */
export const INSTALL_WINDOW_MS = 60_000

/**
 * Whether this launch lands in the middle of the app's own update: a restart
 * into `pending.version` began moments ago, this is still older, and ShipIt is
 * at work. Such a launch (someone reopening the app from Spotlight or the Dock
 * while it installs) makes ShipIt give up, so it should quit at once: ShipIt
 * opens the new version itself when it is done.
 */
export function landsMidInstall(
  pending: { version?: unknown; restartAt?: unknown } | null,
  current: string,
  now: number,
  shipItRunning: () => boolean,
): boolean {
  if (!pending || typeof pending.version !== 'string' || typeof pending.restartAt !== 'number') return false
  if (now - pending.restartAt < 0 || now - pending.restartAt > INSTALL_WINDOW_MS) return false
  return newer(pending.version, current) && shipItRunning()
}

/** Whether `a` is a later version than `b` (x.y.z, then a release after its prereleases). */
export function newer(a: string, b: string): boolean {
  const parse = (v: string) => {
    const [core, pre] = v.split('-', 2)
    return { n: core.split('.').map((x) => Number(x) || 0), pre: pre ?? null }
  }
  const x = parse(a)
  const y = parse(b)
  for (let i = 0; i < 3; i++) if ((x.n[i] ?? 0) !== (y.n[i] ?? 0)) return (x.n[i] ?? 0) > (y.n[i] ?? 0)
  if (x.pre === y.pre) return false
  if (x.pre === null) return true
  if (y.pre === null) return false
  return x.pre.localeCompare(y.pre, undefined, { numeric: true }) > 0
}

function firstLine(s: string): string {
  const line = s.split('\n')[0].trim()
  return line.length > 200 ? `${line.slice(0, 200)}…` : line || 'Unknown error'
}
