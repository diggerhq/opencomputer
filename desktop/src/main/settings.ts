// The person's settings for the app's surfaces outside its window (work 159):
// the menu bar icon, the Dock badge and the new-thread shortcut. Kept per
// device in a JSON file in the app's profile; never synced, never sent.
export type MenuBarMode = 'count' | 'dot' | 'off'

export type Settings = {
  menuBar: MenuBarMode
  dockBadge: boolean
  /** An Electron accelerator from `hotkeyChoices()`, or null for none. */
  hotkey: string | null
}

/**
 * What the person may choose for S11's system-wide shortcut; the first is the
 * default. Windows keeps Alt+Space for a window's system menu, and GNOME and
 * KDE take it too, so elsewhere it starts at Ctrl+Alt+Space.
 */
export function hotkeyChoices(platform: NodeJS.Platform = process.platform): string[] {
  return platform === 'darwin' ? ['Alt+Space', 'Control+Alt+Space', 'Command+Shift+Space'] : ['Control+Alt+Space', 'Control+Shift+Space']
}

export function defaults(platform: NodeJS.Platform = process.platform): Settings {
  return { menuBar: 'count', dockBadge: true, hotkey: hotkeyChoices(platform)[0] }
}

/** A file's contents as settings: anything missing or not one of the choices is the default. */
export function parseSettings(text: string | null, platform: NodeJS.Platform = process.platform): Settings {
  const d = defaults(platform)
  let raw: Record<string, unknown> = {}
  try {
    const v: unknown = text ? JSON.parse(text) : {}
    if (v && typeof v === 'object' && !Array.isArray(v)) raw = v as Record<string, unknown>
  } catch {
    // a damaged file: the defaults
  }
  return {
    menuBar: raw.menuBar === 'count' || raw.menuBar === 'dot' || raw.menuBar === 'off' ? raw.menuBar : d.menuBar,
    dockBadge: typeof raw.dockBadge === 'boolean' ? raw.dockBadge : d.dockBadge,
    hotkey: raw.hotkey === null || (typeof raw.hotkey === 'string' && hotkeyChoices(platform).includes(raw.hotkey)) ? raw.hotkey : d.hotkey,
  }
}

/** An accelerator as the platform writes it: ⌥Space on a Mac, Ctrl+Alt+Space elsewhere. */
export function hotkeyLabel(accelerator: string, platform: NodeJS.Platform = process.platform): string {
  const keys = accelerator.split('+')
  if (platform !== 'darwin') return keys.map((k) => (k === 'Control' ? 'Ctrl' : k)).join('+')
  // Apple's order: Control, Option, Shift, Command.
  const mac: Record<string, string> = { Control: '⌃', Alt: '⌥', Shift: '⇧', Command: '⌘' }
  const mods = ['Control', 'Alt', 'Shift', 'Command'].filter((m) => keys.includes(m)).map((m) => mac[m])
  return mods.join('') + keys.filter((k) => !(k in mac)).join('')
}
