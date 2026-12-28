// Keeps the UI current in a running app (work 186): looks for a newer bundle,
// takes it when no one is looking, and goes back if its page never comes up.
// All of it is the main process's, so a broken page still gets its fix.
import { builtinVersion, chooseBundle, condemn, fetchBundle, MAX_TRIES, readState, settle, tried, type Chosen } from './bundle'

export type UiTimes = { first: number; tick: number; look: number; lookOnFocus: number; away: number; trial: number; byHand: number }

const MINUTE = 60_000
export const UI_TIMES: UiTimes = {
  /** After launch, the first look. */
  first: 10_000,
  tick: 30_000,
  look: 15 * MINUTE,
  lookOnFocus: 5 * MINUTE,
  /** Without focus this long, a window that still shows is taken as left. */
  away: 5 * MINUTE,
  /** For a new bundle's page to come up. */
  trial: 30_000,
  /** How long Reload waits for a newer bundle before it only reloads. */
  byHand: 10_000,
}

export type UiDeps = {
  root: string
  builtin: string
  base: string
  /** Empty: the built-in bundle, and nothing is looked for. */
  keyPem: string
  shell: number
  fetch: typeof fetch
  /** Load the page again. */
  reload(): void
  /** How long no one has looked at the window: Infinity while hidden or minimised, 0 while it has focus. */
  awayFor(): number
  /** The published bundle needs a newer app. */
  shellTooOld(): void
  times?: UiTimes
}

export class UiUpdates {
  private chosen: Chosen
  private readonly builtinVersion: number
  private readonly t: UiTimes
  private lookedAt = 0
  private looking: Promise<void> | null = null
  /** The page holds something a reload, or a restart of the app, would lose. */
  busy = false
  private trialTimer: ReturnType<typeof setTimeout> | null = null
  private timers: ReturnType<typeof setTimeout>[] = []

  constructor(private readonly d: UiDeps) {
    this.t = d.times ?? UI_TIMES
    this.builtinVersion = builtinVersion(d.builtin)
    this.chosen = this.choose()
  }

  get dir(): string {
    return this.chosen.dir
  }
  get version(): number {
    return this.chosen.version
  }

  start(): void {
    if (!this.d.keyPem) return
    this.timers.push(
      setTimeout(() => void this.look(), this.t.first),
      setInterval(() => this.tick(), this.t.tick),
    )
  }

  stop(): void {
    for (const t of this.timers) clearTimeout(t)
    this.timers = []
    this.endTrial()
  }

  /** The surface's document was loaded. Until it says `ready`, a new bundle is on trial. */
  loaded(): void {
    this.busy = false
    this.endTrial()
    if (!this.chosen.trial) return
    // Reloaded by hand again and again, as one does with a blank window.
    if (readState(this.d.root).tries >= MAX_TRIES) return this.goBack()
    tried(this.d.root)
    this.awaitReady()
  }

  /** The page went before it could say: signed out, or the window closed. That says nothing of the bundle. */
  unloaded(): void {
    this.busy = false
    this.endTrial()
  }

  /** The surface is up. */
  ready(): void {
    if (!this.trialTimer) return
    this.endTrial()
    settle(this.d.root, this.chosen.version)
    this.chosen.trial = false
  }

  /** The page holds something a reload would lose. */
  setBusy(busy: boolean): void {
    this.busy = busy
  }

  focused(): void {
    if (this.d.keyPem && Date.now() - this.lookedAt >= this.t.lookOnFocus) void this.look()
  }

  /** Reload, by hand: with the newest there is, if it can be had soon. */
  async reloadNow(): Promise<void> {
    if (this.d.keyPem) {
      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([this.look(), new Promise((r) => (timer = setTimeout(r, this.t.byHand)))])
      clearTimeout(timer)
    }
    if (!this.take()) this.d.reload()
  }

  private tick(): void {
    if (Date.now() - this.lookedAt >= this.t.look) void this.look()
    if (!this.busy && this.d.awayFor() >= this.t.away) this.take()
  }

  /** Fetch a newer bundle, if there is one. One at a time, and never over one on trial. */
  look(): Promise<void> {
    if (this.chosen.trial) return Promise.resolve()
    this.looking ??= this.fetchNewer().finally(() => (this.looking = null))
    return this.looking
  }

  private async fetchNewer(): Promise<void> {
    this.lookedAt = Date.now()
    const { root, base, keyPem, shell, fetch } = this.d
    const { bad, next } = readState(root)
    try {
      const got = await fetchBundle({
        root,
        base,
        keyPem,
        shell,
        fetch,
        newerThan: Math.max(this.chosen.version, bad, next ? Number(next.slice(1)) : 0),
        have: [this.chosen.dir, ...(next ? [`${root}/${next}`] : [])],
      })
      if (got.kind === 'shell-too-old') this.d.shellTooOld()
    } catch {
      // Offline, or a deploy was under way: the next look tries again.
    }
  }

  /** Serve the bundle that is waiting, and load the page again, in one step: a page never gets another version's files. */
  private take(): boolean {
    if (this.chosen.trial || this.looking || !readState(this.d.root).next) return false
    const before = this.chosen
    this.chosen = this.choose()
    if (this.chosen.dir === before.dir) return false
    this.d.reload()
    return true
  }

  private choose(): Chosen {
    const { root, builtin, keyPem, shell } = this.d
    return chooseBundle({ root, builtin, builtinVersion: this.builtinVersion, keyPem, shell })
  }

  private awaitReady(): void {
    const from = Date.now()
    this.trialTimer = setTimeout(() => {
      // The computer slept: the page has not had its time.
      if (Date.now() - from > this.t.trial * 1.5) return this.awaitReady()
      this.trialTimer = null
      this.goBack()
    }, this.t.trial)
  }

  private goBack(): void {
    condemn(this.d.root, this.chosen.version)
    this.chosen = this.choose()
    this.d.reload()
  }

  private endTrial(): void {
    if (this.trialTimer) clearTimeout(this.trialTimer)
    this.trialTimer = null
  }
}
