// The main process of the desktop app (spec section 24). It owns what a page must
// not: the token, the socket, the windows, the notifications. Everything a
// page can ask of it arrives as one of the bridge's messages (section 42.3).
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { hostname } from 'node:os'
import { join, resolve } from 'node:path'
import {
  app,
  autoUpdater as nativeUpdater,
  BrowserWindow,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  net,
  nativeImage,
  Notification,
  powerMonitor,
  protocol,
  safeStorage,
  session,
  shell,
  type IpcMainEvent,
  type Session,
  type WebContents,
} from 'electron'
import { APP_ORIGIN, IPC_PRINCIPAL, IPC_TO_MAIN, IPC_WEB, IPC_TO_PAGE, SHELL_API, type AppUpdate, type Frame, type MainToPage, type Notice, type OpenTarget, type PageToMain } from '../shared/bridge'
import { Auth } from './auth'
import { edgeUrl, LIVE_PATH, START_HOTKEY, uiBundleKey, UPDATE_URL } from './config'
import { locationTarget, parseDeepLink } from './deeplink'
import { appUpdate, missed, type Release } from './releases'
import { Router } from './router'
import { createHandler } from './scheme'
import { LiveSocket } from './socket'
import { autoUpdater } from 'electron-updater'
import { UI_TIMES, UiUpdates } from './ui-updates'
import { channelOf, landsMidInstall, menuLabel, UPDATE_TIMES, Updates, type Updater } from './updates'

const APP = `${APP_ORIGIN}/`
const SIGN_IN = `${APP}__shell/signin.html`
const PARTITION = 'persist:app'
/** With the window in front, this much more without a key or the mouse before it counts as left. */
const IDLE_MARGIN_MS = 10 * 60_000

protocol.registerSchemesAsPrivileged([
  { scheme: 'oc', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, codeCache: true } },
])

// Opened while ShipIt installs this app's update (from Spotlight or the Dock,
// in the seconds the app is gone): ShipIt would give up on seeing it running
// ("App Still Running") and leave the old version, so it steps aside, and
// ShipIt opens the new version when it is done.
function midInstall(): boolean {
  if (process.platform !== 'darwin' || !app.isPackaged) return false
  try {
    const pending = JSON.parse(readFileSync(join(app.getPath('userData'), 'update-pending.json'), 'utf8')) as { version?: unknown; restartAt?: unknown }
    return landsMidInstall(pending, app.getVersion(), Date.now(), () => {
      try {
        execFileSync('/usr/bin/pgrep', ['-f', `${app.getAppPath().split('/Contents/')[0]}/Contents/Frameworks/Squirrel.framework/Resources/ShipIt`], { stdio: 'ignore', timeout: 2000 })
        return true
      } catch {
        return false
      }
    })
  } catch {
    return false
  }
}

// One instance: a second launch (a deep link on Windows and Linux) goes to the first.
if (midInstall()) {
  app.exit(0)
} else if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  void main()
}

async function main(): Promise<void> {
  // A link that arrives before the window exists waits here.
  let pendingOpen: OpenTarget | null = null
  let deliverOpen: (target: OpenTarget) => void = (target) => (pendingOpen = target)
  app.on('open-url', (event, url) => {
    event.preventDefault()
    const target = parseDeepLink(url)
    if (target) deliverOpen(target)
  })
  app.on('second-instance', (_event, argv) => {
    const target = argv.map(parseDeepLink).find(Boolean)
    deliverOpen(target ?? {})
  })
  // On Windows and Linux a link that starts the app is in its own arguments.
  pendingOpen = process.argv.map(parseDeepLink).find((t) => t !== null) ?? null
  // An unpackaged run is `electron <dir>`: Windows must be told the directory too.
  if (process.defaultApp && process.argv[1]) app.setAsDefaultProtocolClient('opencomputer', process.execPath, [resolve(process.argv[1])])
  else app.setAsDefaultProtocolClient('opencomputer')
  // Windows shows a notification only for an app with this id (the installer's shortcut carries it).
  if (process.platform === 'win32') app.setAppUserModelId('dev.opencomputer.desktop')

  await app.whenReady()

  // A development run on a Linux machine without a key store (CI under xvfb).
  const plainKeyStore = !app.isPackaged && process.platform === 'linux' && !!process.env.OC_PLAIN_KEY_STORE
  if (plainKeyStore) safeStorage.setUsePlainTextEncryption(true)
  // On Linux without a keyring (no Secret Service, no KWallet) Electron falls
  // back to a key written in its own source: that is no key store.
  const keyStore = () =>
    safeStorage.isEncryptionAvailable() &&
    (process.platform !== 'linux' || plainKeyStore || !['basic_text', 'unknown'].includes(safeStorage.getSelectedStorageBackend()))

  const edge = edgeUrl(app.isPackaged)
  const userData = app.getPath('userData')
  const credentialFile = join(userData, 'credential.bin')
  const stateFile = join(userData, 'window-state.json')
  const pendingUpdateFile = join(userData, 'update-pending.json')
  const backupRoot = join(userData, 'backup')

  const auth = new Auth({
    edge,
    deviceName: hostname(),
    fetch: (input, init) => net.fetch(input as string, init),
    openExternal: (url) => shell.openExternal(url),
    load: () => (existsSync(credentialFile) ? readFileSync(credentialFile) : null),
    save: (sealed) => {
      if (sealed === null) rmSync(credentialFile, { force: true })
      else if (sealed.length) writeFileSync(credentialFile, sealed, { mode: 0o600 })
    },
    // Without a key store the refresh token is not written at all: the
    // person signs in again at next launch.
    seal: (plain) => (keyStore() ? safeStorage.encryptString(plain) : Buffer.alloc(0)),
    unseal: (sealed) => safeStorage.decryptString(sealed),
  })

  // ---- The UI bundle and the oc://app/ handler ----

  const packagedUi = join(app.getAppPath(), 'ui')
  const placeholder = join(app.getAppPath(), 'dist', 'placeholder')
  // The shell's own tests exercise the bridge through the placeholder page.
  const builtin = (app.isPackaged || process.env.OC_UI !== 'placeholder') && existsSync(join(packagedUi, 'index.html')) ? packagedUi : placeholder
  const uiRoot = join(userData, 'ui')
  mkdirSync(uiRoot, { recursive: true })
  let leftAt = Date.now()
  /** How long no one has looked at the window: it is out of sight, behind another, or the computer is left alone. */
  function awayFor(): number {
    const win = mainWindow
    if (!win || win.isDestroyed() || !win.isVisible() || win.isMinimized()) return Infinity
    // In front, it may be being read: that takes longer to count as left.
    const idle = powerMonitor.getSystemIdleTime() * 1000 - IDLE_MARGIN_MS
    return Math.max(0, idle, win.isFocused() ? 0 : Date.now() - leftAt)
  }
  const ui = new UiUpdates({
    root: uiRoot,
    builtin,
    base: `${edge}/desktop/ui`,
    keyPem: uiBundleKey(app.isPackaged),
    shell: SHELL_API,
    fetch: (input, init) => net.fetch(input as string, init),
    reload: () => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.reload()
      setAbout()
    },
    awayFor,
    shellTooOld: () => {
      if (updates.state.kind !== 'unsupported') updates.check()
    },
    // A test cannot wait half a minute for each step.
    times: !app.isPackaged && process.env.OC_UI_FAST ? { ...UI_TIMES, first: 500, tick: 250, look: 500, trial: 3000 } : UI_TIMES,
  })

  const ses: Session = session.fromPartition(PARTITION)
  ses.protocol.handle(
    'oc',
    createHandler({
      edge,
      uiDir: () => ui.dir,
      shellDir: join(app.getAppPath(), 'dist', 'shell'),
      signedIn: () => auth.principal !== null,
      token: () => auth.token(),
      invalidate: (t) => auth.invalidate(t),
      fetch: (input, init) => net.fetch(input as string, init),
    }),
  )
  // The app asks for few permissions through a page: notifications are the
  // main process's. Copying text, and the microphone for a voice call (design
  // 035 in serverless-agents-ws), are what a page may do; never the camera.
  const allowed = (permission: string, origin: string) =>
    (permission === 'clipboard-sanitized-write' || permission === 'media') && origin.startsWith(APP_ORIGIN)
  ses.setPermissionRequestHandler((wc, permission, cb, details) => {
    const types = 'mediaTypes' in details ? (details.mediaTypes ?? []) : []
    const audioOnly = permission !== 'media' || (types.length > 0 && types.every((t) => t === 'audio'))
    cb(audioOnly && allowed(permission, wc?.getURL() ?? ''))
  })
  ses.setPermissionCheckHandler((_wc, permission, origin, details) =>
    allowed(permission, origin) && (permission !== 'media' || details.mediaType !== 'video'))

  // ---- Navigation is fenced (section 24.2), for every web contents there will ever be ----

  app.on('web-contents-created', (_event, wc) => {
    const stay = (event: { preventDefault(): void }, url: string) => {
      if (!url.startsWith(APP)) event.preventDefault()
    }
    wc.on('will-navigate', stay)
    wc.on('will-redirect', stay)
    wc.on('will-attach-webview', (event) => event.preventDefault())
    wc.setWindowOpenHandler(({ url }) => {
      openExternal(url)
      return { action: 'deny' }
    })
  })

  function openExternal(url: string): void {
    try {
      if (new URL(url).protocol === 'https:') void shell.openExternal(url)
    } catch {
      // not a URL
    }
  }

  // ---- Windows ----

  type WindowState = { bounds?: Electron.Rectangle; path?: string }
  let windowState: WindowState = {}
  try {
    windowState = JSON.parse(readFileSync(stateFile, 'utf8')) as WindowState
  } catch {
    // first launch
  }
  const saveWindowState = () => writeFileSync(stateFile, JSON.stringify(windowState))

  const webPreferences: Electron.WebPreferences = {
    partition: PARTITION,
    preload: join(app.getAppPath(), 'dist', 'preload.cjs'),
    contextIsolation: true,
    sandbox: true,
    nodeIntegration: false,
    webviewTag: false,
    // A hidden page keeps its timers, which notifications depend on (section 24.3).
    backgroundThrottling: false,
  }

  let quitting = false
  app.on('before-quit', () => (quitting = true))
  // Restarting into an update closes the windows before 'before-quit': without
  // this the Mac's close handler hides the window, and the app never quits.
  nativeUpdater.on('before-quit-for-update', () => (quitting = true))

  let mainWindow: BrowserWindow | null = null
  // The page has said hello on its channel: its listeners are in place, so
  // an `open` sent now is heard. Before that, the target waits.
  let listening = false
  const windows = () => [mainWindow].filter((w): w is BrowserWindow => !!w && !w.isDestroyed())

  /** The newer app the page shows, if there is one. */
  let update: AppUpdate | null = null

  function send(wc: WebContents | undefined, msg: MainToPage): void {
    if (wc && !wc.isDestroyed()) wc.send(IPC_TO_PAGE, msg)
  }
  const onApp = (wc: WebContents) => wc.getURL().startsWith(APP) && !wc.getURL().startsWith(`${APP}__shell/`)

  // The surface is one document: what is open is told to it, not put in the URL.
  const homeUrl = () => (auth.principal ? APP : SIGN_IN)

  /** A document that loads into a window starts with no subscriptions and is told the socket's state. */
  function attach(wc: WebContents): void {
    wc.on('did-navigate', () => {
      forget(wc)
      // The app's document has no one to show while signed out (a reload
      // that raced sign-out): the sign-in page instead of a blank window.
      if (!auth.principal && onApp(wc)) void wc.loadURL(SIGN_IN).catch(() => {})
    })
    wc.on('did-finish-load', () => {
      if (!auth.principal || !onApp(wc)) return
      if (socket.state === 'open') send(wc, { t: 'chan.state', state: 'open' })
      if (update) send(wc, { t: 'update', update })
    })
  }

  function createMainWindow(): BrowserWindow {
    const win = new BrowserWindow({
      width: 1280,
      height: 820,
      minWidth: 720,
      minHeight: 480,
      ...windowState.bounds,
      show: false,
      title: 'OpenComputer',
      // Windows and Linux: the menu bar shows while Alt is held.
      autoHideMenuBar: true,
      webPreferences,
    })
    mainWindow = win
    const wc = win.webContents
    attach(wc)
    win.once('ready-to-show', () => win.show())
    win.on('close', (event) => {
      windowState.bounds = win.getNormalBounds()
      saveWindowState()
      // Closing the window keeps the page alive, hidden, so it still
      // notifies; Quit ends the app.
      if (!quitting && process.platform === 'darwin') {
        event.preventDefault()
        win.hide()
      }
    })
    win.on('closed', () => {
      forget(wc)
      ui.unloaded()
      mainWindow = null
    })
    wc.on('did-navigate', () => {
      listening = false
      if (auth.principal && onApp(wc)) ui.loaded()
      else ui.unloaded()
    })
    win.on('focus', () => ui.focused())
    win.on('blur', () => (leftAt = Date.now()))
    void win.loadURL(homeUrl())
    return win
  }

  function showMain(): BrowserWindow {
    const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : createMainWindow()
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
    return win
  }

  deliverOpen = (target) => {
    const win = showMain()
    if (!auth.principal) return
    if (!listening) pendingOpen = target
    else send(win.webContents, { t: 'open', target })
  }

  // ---- The socket ----

  const router = new Router<WebContents>()
  const socket = new LiveSocket({
    url: edge.replace(/^http/, 'ws') + LIVE_PATH,
    token: () => auth.token(),
    invalidate: (t) => auth.invalidate(t),
    renewIn: () => auth.renewIn(),
    onFrame: (frame) => {
      for (const wc of router.incoming(frame)) send(wc, { t: 'chan.frame', frame })
    },
    onState: (state) => {
      if (state === 'closed') router.closed()
      for (const win of windows()) send(win.webContents, { t: 'chan.state', state })
      if (state === 'open') for (const [wc, frame] of router.opened()) relay(wc, frame)
    },
  })

  /** A window's frame, to the socket or to where the router says. */
  function relay(wc: WebContents, frame: Frame): void {
    const { forward, reply, restart } = router.outgoing(wc, frame)
    if (forward) socket.send(frame)
    if (reply) send(wc, { t: 'chan.frame', frame: reply })
    if (restart) send(wc, { t: 'chan.state', state: 'closed' })
  }
  powerMonitor.on('resume', () => socket.kick())

  function forget(wc: WebContents): void {
    for (const stream of router.remove(wc)) socket.send({ t: 'unsub', stream })
  }

  // ---- Notifications (R27) ----

  const shown = new Set<Notification>()
  function notify(from: WebContents, n: Notice): void {
    if (!Notification.isSupported()) return
    const choices = n.askId ? (n.choices ?? []) : []
    const notification = new Notification({
      title: n.title,
      body: n.body,
      actions: choices.map((c) => ({ type: 'button' as const, text: c.label })),
    })
    shown.add(notification)
    const page = () => (!from.isDestroyed() && onApp(from) ? from : mainWindow?.webContents)
    notification.on('click', () => {
      shown.delete(notification)
      deliverOpen({ threadId: n.threadId, ...(n.askId ? { askId: n.askId } : {}) })
    })
    notification.on('action', (_event, index) => {
      shown.delete(notification)
      const choice = choices[index]
      // The page sends it as the thread's own `answer` entry (section 19.1).
      if (choice && n.askId) send(page(), { t: 'answer', threadId: n.threadId, askId: n.askId, choice: choice.id })
    })
    notification.on('close', () => shown.delete(notification))
    notification.show()
  }

  // ---- The badge ----

  // macOS and Linux (Unity's launcher API) count on the app's icon; Windows
  // has no count, so the taskbar button gets a dot.
  let dot: Electron.NativeImage | null = null
  function badge(count: number): void {
    if (process.platform !== 'win32') {
      app.setBadgeCount(count)
      return
    }
    dot ??= redDot(16)
    for (const win of windows()) win.setOverlayIcon(count ? dot : null, count ? `${count} unread` : '')
  }

  // ---- Backups of the write queue and drafts (section 26.3) ----

  const backupDir = () => {
    const p = auth.principal
    return p ? join(backupRoot, createHash('sha256').update(`${p.org}/${p.subject}`).digest('hex').slice(0, 32)) : null
  }
  const writes = new Map<string, Promise<void>>()
  function backupWrite(what: string, data: Uint8Array): void {
    const dir = backupDir()
    if (!dir) return
    const file = join(dir, `${what}.bin`)
    const next = (writes.get(file) ?? Promise.resolve())
      .then(async () => {
        await mkdir(dir, { recursive: true })
        await writeFile(`${file}.tmp`, data, { mode: 0o600 })
        await rename(`${file}.tmp`, file)
      })
      .catch(() => {})
    writes.set(file, next)
  }
  async function backupRead(what: string): Promise<Uint8Array | null> {
    const dir = backupDir()
    if (!dir) return null
    const file = join(dir, `${what}.bin`)
    await writes.get(file)
    try {
      return new Uint8Array(await readFile(file))
    } catch {
      return null
    }
  }

  // ---- The bridge ----

  /** Every message's sender is the main frame of one of this app's windows, on oc://app/. */
  function trusted(event: IpcMainEvent): boolean {
    const frame = event.senderFrame
    return !!frame && frame === event.sender.mainFrame && frame.url.startsWith(APP) && windows().some((w) => w.webContents === event.sender)
  }

  ipcMain.on(IPC_PRINCIPAL, (event) => {
    event.returnValue = trusted(event) && onApp(event.sender) ? auth.principal : null
  })
  // The web app's origin, for the pages the surface opens in the browser (billing, connections).
  ipcMain.on(IPC_WEB, (event) => {
    event.returnValue = trusted(event) && onApp(event.sender) ? edge : null
  })

  const isString = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max
  const isBackup = (v: unknown): v is 'queue' | 'drafts' => v === 'queue' || v === 'drafts'

  ipcMain.on(IPC_TO_MAIN, (event, msg: PageToMain) => {
    if (!trusted(event) || !msg || typeof msg !== 'object') return
    const wc = event.sender
    if (msg.t === 'signin') {
      auth.signIn().then(
        () => app.focus({ steal: true }),
        (e: Error) => send(wc, { t: 'signin.error', message: e.message }),
      )
      return
    }
    // Everything below is the surface's, and only while signed in.
    if (!auth.principal || !onApp(wc)) return
    switch (msg.t) {
      case 'chan.send': {
        const frame = msg.frame as Frame
        if (!frame || typeof frame !== 'object' || typeof frame.t !== 'string' || frame.t === 'auth') return
        if (frame.t === 'hello' && wc === mainWindow?.webContents && !listening) {
          listening = true
          // A waiting target, or else where the window was when it last closed.
          const target = pendingOpen ?? locationTarget(windowState.path ?? '/')
          pendingOpen = null
          if (target) send(wc, { t: 'open', target })
        }
        relay(wc, frame)
        return
      }
      case 'subs':
        if (Array.isArray(msg.streams) && msg.streams.length <= 128 && msg.streams.every((s) => isString(s, 128))) router.setSubs(wc, msg.streams)
        return
      case 'backup.write':
        if (isBackup(msg.what) && msg.data instanceof Uint8Array && msg.data.byteLength <= 64 * 1024 * 1024) backupWrite(msg.what, msg.data)
        return
      case 'backup.read':
        if (isBackup(msg.what) && isString(msg.id, 64)) {
          const id = msg.id
          void backupRead(msg.what).then((data) => send(wc, { t: 'backup.data', id, data }))
        }
        return
      case 'open.external':
        if (isString(msg.url, 4096)) openExternal(msg.url)
        return
      case 'location':
        if (wc === mainWindow?.webContents && isString(msg.path, 2048) && msg.path.startsWith('/') && !msg.path.startsWith('//')) {
          windowState.path = msg.path
          saveWindowState()
        }
        return
      case 'badge':
        if (Number.isInteger(msg.count) && msg.count >= 0) badge(Math.min(msg.count, 9999))
        return
      case 'ready':
        if (wc === mainWindow?.webContents) ui.ready()
        return
      case 'busy':
        if (wc === mainWindow?.webContents) ui.setBusy(msg.busy === true)
        return
      case 'update.install':
        if (update?.by === 'download') openExternal(`${edge}/desktop/download/linux-deb`)
        else updates.restart()
        return
      case 'notify': {
        const n = msg.n
        if (!n || !isString(n.threadId, 64) || !isString(n.title, 256) || !isString(n.body, 1024)) return
        if (n.askId !== undefined && !isString(n.askId, 64)) return
        if (n.choices !== undefined && !(Array.isArray(n.choices) && n.choices.length <= 4 && n.choices.every((c) => c && isString(c.id, 128) && isString(c.label, 64)))) return
        notify(wc, n)
        return
      }
      case 'signout':
        void auth.signOut()
        return
      case 'orgs.read':
        if (isString(msg.id, 64)) {
          const id = msg.id
          void auth.orgs().then((orgs) => send(wc, { t: 'orgs', id, orgs }))
        }
        return
      case 'org.switch':
        if (isString(msg.org, 128)) auth.switchOrg(msg.org).catch((e: Error) => send(wc, { t: 'org.error', message: e.message }))
        return
    }
  })

  // ---- Signed in, signed out ----

  function signedIn(): void {
    socket.start()
    // S11: the hotkey brings the window forward at the start box.
    if (!globalShortcut.isRegistered(START_HOTKEY)) globalShortcut.register(START_HOTKEY, () => deliverOpen({ new: true }))
  }

  let lastPrincipal = auth.principal
  auth.onChange((principal) => {
    const before = lastPrincipal
    lastPrincipal = principal
    if (principal) {
      if (before && before.org !== principal.org) {
        // Another org: nothing open or subscribed carries over, and the
        // socket reconnects as the new principal.
        socket.stop()
        listening = false
        pendingOpen = null
        badge(0)
        windowState = { bounds: windowState.bounds }
        saveWindowState()
      }
      signedIn()
      for (const win of windows()) send(win.webContents, { t: 'principal', principal })
      void showMain().loadURL(homeUrl())
      return
    }
    // Signed out, or the credential was refused (section 20): the page is
    // told, then everything kept for that principal goes.
    socket.stop()
    globalShortcut.unregister(START_HOTKEY)
    for (const win of windows()) send(win.webContents, { t: 'signed-out' })
    badge(0)
    windowState = { bounds: windowState.bounds }
    saveWindowState()
    rmSync(backupRoot, { recursive: true, force: true })
    const win = showMain()
    void win
      .loadURL(SIGN_IN)
      .catch(() => {})
      .then(() => ses.clearStorageData())
  })

  // ---- Updates (spec section 24.1) ----

  const version = app.getVersion()
  // The UI's version is its commit's time (work 186).
  const uiDate = () => (ui.version ? `UI of ${new Date(ui.version * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC` : '')
  function setAbout(): void {
    app.setAboutPanelOptions({ applicationName: app.name, applicationVersion: version, version: uiDate(), copyright: 'Copyright © OpenComputer', website: 'https://opencomputer.dev' })
  }
  setAbout()
  // A test drives the update through this in place of electron-updater, which only a packaged app has.
  const testUpdater =
    !app.isPackaged && process.env.OC_FAKE_UPDATER
      ? ((globalThis as { ocUpdater?: EventEmitter }).ocUpdater = Object.assign(new EventEmitter(), { checkForUpdates: async () => {}, quitAndInstall: () => app.quit() }))
      : null
  const updates: Updates = new Updates(
    (testUpdater as Updater | null) ?? autoUpdater,
    version,
    {
      changed: () => {
        setMenu()
        tellPage()
      },
      tell: (m) => void tellUpdate(m),
      remember: (v) => {
        try {
          if (v) writeFileSync(pendingUpdateFile, JSON.stringify({ version: v }))
          else rmSync(pendingUpdateFile, { force: true })
        } catch {
          // Only the warning about a missed install depends on it.
        }
      },
      restarting: (v) => {
        try {
          writeFileSync(pendingUpdateFile, JSON.stringify({ version: v, restartAt: Date.now() }))
        } catch {
          // Then a launch during the install is not held back.
        }
      },
    },
    testUpdater
      ? undefined
      : !app.isPackaged
      ? 'A development build does not update itself.'
      : process.platform === 'linux' && !process.env.APPIMAGE
        ? 'This install updates with your package manager, or from opencomputer.dev.'
        : undefined,
    testUpdater ? { tick: 250, check: 1000 } : UPDATE_TIMES,
  )

  // What the page shows of it. The count comes from the list of releases,
  // read on its own: an update already downloaded can fall further behind.
  let behind: Release[] | null = null
  const manual = app.isPackaged && updates.state.kind === 'unsupported'
  function tellPage(): void {
    const next = appUpdate(updates.state.kind === 'ready' ? updates.state.version : null, behind, manual)
    if (JSON.stringify(next) === JSON.stringify(update)) return
    update = next
    for (const win of windows()) if (auth.principal && onApp(win.webContents)) send(win.webContents, { t: 'update', update })
  }
  async function countReleases(): Promise<void> {
    try {
      const res = await net.fetch(testUpdater ? `${edge}/desktop/updates/releases.json` : `${UPDATE_URL}/releases.json`, { cache: 'no-store' })
      if (!res.ok) return
      behind = missed(await res.json(), version)
      tellPage()
    } catch {
      // Offline, or not a list: the page shows no count.
    }
  }

  async function tellUpdate(m: { title: string; detail: string; restart?: boolean }): Promise<void> {
    const options = { type: 'info' as const, message: m.title, detail: m.detail, buttons: m.restart ? ['Restart', 'Later'] : ['OK'], defaultId: 0, cancelId: m.restart ? 1 : 0 }
    const win = BrowserWindow.getFocusedWindow() ?? mainWindow
    const { response } = await (win && !win.isDestroyed() ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options))
    if (m.restart && response === 0) updates.restart()
  }
  function about(): void {
    if (process.platform === 'darwin') return app.showAboutPanel()
    void dialog.showMessageBox({ type: 'info', message: app.name, detail: `Version ${version}\n${uiDate() ? `${uiDate()}\n` : ''}Copyright © OpenComputer`, buttons: ['OK'] })
  }

  // ---- The menu ----

  function setMenu(): void {
    const u = menuLabel(updates.state)
    const updateItem = { label: u.label, enabled: u.enabled, click: () => (updates.state.kind === 'ready' ? updates.restart() : updates.check(true)) }
    Menu.setApplicationMenu(
      Menu.buildFromTemplate([
        ...(process.platform === 'darwin'
          ? [
              {
                label: app.name,
                submenu: [
                  { label: `About ${app.name}`, click: about },
                  updateItem,
                  { type: 'separator' as const },
                  { label: 'Sign Out', click: () => void auth.signOut() },
                  { type: 'separator' as const },
                  { role: 'hide' as const },
                  { role: 'hideOthers' as const },
                  { role: 'unhide' as const },
                  { type: 'separator' as const },
                  { role: 'quit' as const },
                ],
              },
            ]
          : []),
        {
          label: 'File',
          submenu: [
            { label: 'New Thread', accelerator: 'CommandOrControl+N', click: () => deliverOpen({ new: true }) },
            { role: 'close' as const },
            // On a Mac these are in the app's menu.
            ...(process.platform === 'darwin'
              ? []
              : [{ type: 'separator' as const }, { label: 'Sign Out', click: () => void auth.signOut() }, { type: 'separator' as const }, { role: 'quit' as const }]),
          ],
        },
        { role: 'editMenu' as const },
        { label: 'View', submenu: [{ label: 'Reload', accelerator: 'CommandOrControl+R', click: () => void ui.reloadNow() }, { type: 'separator' as const }, { role: 'resetZoom' as const }, { role: 'zoomIn' as const }, { role: 'zoomOut' as const }, { type: 'separator' as const }, { role: 'togglefullscreen' as const }, ...(app.isPackaged ? [] : [{ role: 'toggleDevTools' as const }])] },
        { role: 'windowMenu' as const },
        // On a Mac these are in the app's menu.
        ...(process.platform === 'darwin' ? [] : [{ label: 'Help', submenu: [updateItem, { type: 'separator' as const }, { label: `About ${app.name}`, click: about }] }]),
      ]),
    )
  }
  setMenu()

  // ---- Start ----

  app.on('activate', () => showMain())
  // On Windows and Linux there is no dock to reopen a hidden window from, so
  // closing it quits (and its notifications stop with it).
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })
  app.on('will-quit', () => globalShortcut.unregisterAll())

  createMainWindow()
  if (auth.principal) signedIn()
  ui.start()
  if (updates.state.kind !== 'unsupported') {
    if (!testUpdater) autoUpdater.setFeedURL({ provider: 'generic', url: UPDATE_URL, channel: channelOf(version), useMultipleRangeRequest: false })
    autoUpdater.autoDownload = true
    autoUpdater.autoInstallOnAppQuit = true
    let pending: string | null = null
    try {
      pending = (JSON.parse(readFileSync(pendingUpdateFile, 'utf8')) as { version?: string }).version ?? null
    } catch {
      // None left by the last run.
    }
    updates.lastPending(pending)
    updates.start()
  }
  if (updates.state.kind !== 'unsupported' || manual) {
    void countReleases()
    setInterval(() => void countReleases(), UPDATE_TIMES.check)
  }
}

/** A filled red circle, `size` pixels across: the Windows taskbar's unread dot. */
function redDot(size: number): Electron.NativeImage {
  const px = Buffer.alloc(size * size * 4)
  const r = size / 2
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      // Coverage of the pixel's centre, softened over one pixel at the edge.
      const a = Math.max(0, Math.min(1, r - Math.hypot(x + 0.5 - r, y + 0.5 - r)))
      const i = (y * size + x) * 4
      // BGRA, premultiplied.
      px[i] = Math.round(0x30 * a)
      px[i + 1] = Math.round(0x3b * a)
      px[i + 2] = Math.round(0xe5 * a)
      px[i + 3] = Math.round(255 * a)
    }
  return nativeImage.createFromBitmap(px, { width: size, height: size })
}
