// The menu bar icon (work 159): how many threads wait on the person, which,
// and a way to start a new one, without bringing the window forward. Built
// from what the page sends (`waiting`, `badge`); names are plain text, as
// everything an agent wrote is outside the page (spec S11).
import type { MenuItemConstructorOptions } from 'electron'
import type { OpenTarget, Waiting } from '../shared/bridge'
import { hotkeyChoices, hotkeyLabel, type MenuBarMode, type Settings } from './settings'

/** At most this many threads are listed; the rest are behind "Show All". */
export const LISTED = 10

/** Which image and title the icon shows. A title is a Mac's text beside the icon. */
export function iconFace(count: number, mode: MenuBarMode): { dot: boolean; title: string; tooltip: string } {
  const tooltip = count ? `OpenComputer: ${count} waiting on you` : 'OpenComputer'
  if (!count) return { dot: false, title: '', tooltip }
  return { dot: true, title: mode === 'count' ? String(Math.min(count, 99)) : '', tooltip }
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

export type MenuActions = {
  open(target: OpenTarget): void
  showMain(): void
  set(change: Partial<Settings>): void
  quit(): void
}

/** The Settings submenu: in the app menu and the icon's menu, so a hidden icon can be brought back. */
export function settingsMenu(s: Settings, a: Pick<MenuActions, 'set'>, platform: NodeJS.Platform = process.platform): MenuItemConstructorOptions[] {
  const mac = platform === 'darwin'
  const radio = (label: string, checked: boolean, change: Partial<Settings>): MenuItemConstructorOptions => ({ label, type: 'radio', checked, click: () => a.set(change) })
  return [
    {
      label: mac ? 'Menu Bar Icon' : 'Tray Icon',
      submenu: [radio('Show Count', s.menuBar === 'count', { menuBar: 'count' }), radio('Show Dot Only', s.menuBar === 'dot', { menuBar: 'dot' }), radio('Hidden', s.menuBar === 'off', { menuBar: 'off' })],
    },
    { label: mac ? 'Dock Badge' : 'App Icon Badge', type: 'checkbox', checked: s.dockBadge, click: () => a.set({ dockBadge: !s.dockBadge }) },
    {
      label: 'New Thread Shortcut',
      submenu: [...hotkeyChoices(platform).map((k) => radio(hotkeyLabel(k, platform), s.hotkey === k, { hotkey: k })), radio('None', s.hotkey === null, { hotkey: null })],
    },
  ]
}

export function iconMenu(items: Waiting[], count: number, s: Settings, a: MenuActions, platform: NodeJS.Platform = process.platform): MenuItemConstructorOptions[] {
  const listed: MenuItemConstructorOptions[] = items.slice(0, LISTED).map((w) => ({
    label: clip(w.title, 60),
    // A second line under the name, on a Mac (macOS 14.4 and later).
    sublabel: clip(w.body, 80),
    click: () => a.open({ threadId: w.threadId, ...(w.askId ? { askId: w.askId } : {}) }),
  }))
  // An older UI bundle sends the count and not the list.
  const more = Math.max(count, items.length) - listed.length
  return [
    { label: count || items.length ? 'Waiting on you' : 'Nothing is waiting on you', enabled: false },
    ...listed,
    ...(more > 0 ? [{ label: listed.length ? `Show All (${more} more)` : `Show ${more} in OpenComputer`, click: () => a.showMain() }] : []),
    { type: 'separator' },
    // The shortcut is shown, not registered here: the global one does that.
    { label: 'New Thread', ...(s.hotkey ? { accelerator: s.hotkey, registerAccelerator: false } : {}), click: () => a.open({ new: true }) },
    { label: 'Open OpenComputer', click: () => a.showMain() },
    { type: 'separator' },
    { label: 'Settings', submenu: settingsMenu(s, a, platform) },
    { label: platform === 'darwin' ? 'Hide Menu Bar Icon' : 'Hide Tray Icon', click: () => a.set({ menuBar: 'off' }) },
    { type: 'separator' },
    { label: 'Quit OpenComputer', click: () => a.quit() },
  ]
}

/** What the page sent, if it is a list of waiting threads; anything malformed is dropped whole. */
export function parseWaiting(v: unknown): Waiting[] | null {
  const str = (x: unknown, max: number): x is string => typeof x === 'string' && x.length <= max
  if (!Array.isArray(v) || v.length > 500) return null
  const out: Waiting[] = []
  for (const w of v as Record<string, unknown>[]) {
    if (!w || typeof w !== 'object' || !str(w.threadId, 64) || !str(w.title, 256) || !str(w.body, 1024)) return null
    if (w.askId !== undefined && !str(w.askId, 64)) return null
    out.push({ threadId: w.threadId, title: w.title, body: w.body, ...(w.askId ? { askId: w.askId as string } : {}) })
  }
  return out
}
