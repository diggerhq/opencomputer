// Where the edge is. Compiled in by build.mjs; an unpackaged run (development,
// tests) may point elsewhere with OC_EDGE_URL. A packaged app reads no
// environment, since whoever sets it would receive the token.
declare const __OC_EDGE__: string
declare const __OC_UI_KEY__: string
declare const __OC_UPDATE_URL__: string

export function edgeUrl(isPackaged: boolean): string {
  const url = (!isPackaged && process.env.OC_EDGE_URL) || __OC_EDGE__
  return url.replace(/\/+$/, '')
}

/** The public routes' prefix on the edge (spec section 34.2); `GET /live` is under it (section 38). */
export const COMPUTER_API_PREFIX = '/api/managed-agents/computer'
export const LIVE_PATH = `${COMPUTER_API_PREFIX}/live`

/**
 * Ed25519 public key (PEM) that signs a fetched UI bundle's manifest; empty:
 * fetched bundles are never used. An unpackaged run has none unless a test
 * gives it one: production's UI must not replace the one being worked on.
 */
export function uiBundleKey(isPackaged: boolean): string {
  return isPackaged ? __OC_UI_KEY__ : (process.env.OC_UI_KEY ?? '')
}
export const UPDATE_URL: string = __OC_UPDATE_URL__

/**
 * S11's system-wide hotkey: Option-Space on a Mac. Windows keeps Alt+Space
 * for a window's system menu, and GNOME and KDE take it too, so elsewhere it
 * is Ctrl+Alt+Space.
 */
export const START_HOTKEY = process.platform === 'darwin' ? 'Alt+Space' : 'Control+Alt+Space'
