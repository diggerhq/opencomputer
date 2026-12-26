import type { CapacitorConfig } from '@capacitor/cli'

// The phone app (work 195). `appId` is provisional until the stores have it.
const config: CapacitorConfig = {
  appId: 'dev.opencomputer.app',
  appName: 'OpenComputer',
  // The surface's desktop bundle, laid out by scripts/bundle.mjs.
  webDir: 'www',
  backgroundColor: '#1a1916',
  plugins: {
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
