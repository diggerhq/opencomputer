import { fileURLToPath, URL } from 'node:url'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'

// The phone app's page opens Live and calls the edge itself (surface/host-mobile.ts), so the document's
// policy lets it. On the Mac, where the main process does both, the policy the app sends with the
// document (desktop/src/main/scheme.ts) still does not: a page is held to both.
function reachEdge(): Plugin {
  const edge = new URL(
    process.env.VITE_OC_EDGE_URL || 'https://app.opencomputer.dev',
  )
  return {
    name: 'reach-edge',
    transformIndexHtml(html) {
      const wide = html.replace(
        "connect-src 'self'",
        `connect-src 'self' ${edge.origin.replace(/^http/, 'ws')} ${edge.origin}`,
      )
      if (wide === html)
        throw new Error('desktop.html has no connect-src to widen')
      return wide
    },
  }
}

// The desktop bundle (spec 25): the surface alone, loaded
// by the Electron shell from its own origin. `npm run build:desktop`.
export default defineConfig({
  plugins: [react(), tailwindcss(), reachEdge()],
  // Both apps serve it at the root of an origin, and may reload it at /thread/…: not './'.
  base: '/',
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
      '@opencomputer/sdk/computer': fileURLToPath(
        new URL('../sdks/typescript/src/computer/index.ts', import.meta.url),
      ),
    },
    // The SDK's source imports zod (its review schema); take this app's copy, so a build
    // needs only web/'s packages installed.
    dedupe: ['zod'],
  },
  build: {
    outDir: 'dist-desktop',
    rollupOptions: {
      input: fileURLToPath(new URL('./desktop.html', import.meta.url)),
    },
  },
  server: { port: 3001 },
})
