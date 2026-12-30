import { readFileSync } from 'node:fs'
import type { CapacitorConfig } from '@capacitor/cli'

const edge = (process.env.VITE_OC_EDGE_URL || 'https://app.opencomputer.dev').replace(/\/+$/, '')
// A build of recorded data keeps its own UI, unless it is given a key to try updates with.
const keyFile = process.env.OC_UI_KEY_FILE ?? (process.env.VITE_OC_DEMO ? null : '../desktop/ui-bundle-key.pub')

// The phone app (work 195). `appId` is provisional until the stores have it.
const config: CapacitorConfig = {
  appId: 'dev.opencomputer.app',
  appName: 'OpenComputer',
  // The surface's desktop bundle, laid out by scripts/bundle.mjs.
  webDir: 'www',
  backgroundColor: '#1a1916',
  plugins: {
    // The app takes newer UI by itself, as the Mac app does (README.md, "The UI updates itself").
    UiUpdates: {
      base: `${edge}/desktop/ui`,
      key: keyFile ? readFileSync(keyFile, 'utf8') : '',
      // What a page can rely on in this app, as a number: raise it with a new plugin, or a change to
      // UiUpdates itself. A UI that cannot do without says so as `phone` in web/desktop-shell.json.
      shell: 1,
    },
    // Native HTTP under `fetch` and XHR: the page calls the edge from its own origin, without CORS.
    CapacitorHttp: { enabled: true },
    // Light icons over the dark ground; the page follows the theme from there (host-mobile.ts).
    SystemBars: { style: 'DARK', initialViewportFitValueHint: 'cover' },
    // The page is made shorter for the keyboard by the app itself (ios/App/App/App.swift): SwiftUI undoes the plugin's own resizing.
    Keyboard: { resize: 'none', style: 'DARK' },
  },
  ios: {
    contentInset: 'never',
  },
  android: {
    // The app's surface is dark until the person chooses (work 195).
    backgroundColor: '#1a1916',
  },
}

export default config
