// First: before any module builds a zod schema.
import './jitless'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { Toaster } from '@/components/ui/sonner'
import type { Host } from './host'
import { PHONE_TOUCH } from './phone/use-phone'
import { SignIn, Unreachable } from './SignIn'
import { Surface } from './Surface'

// The desktop bundle's entry (spec 25): the same surface, given the shell's
// bridge. The phone app (work 195) runs this same bundle, with its own host.
// Opened in a browser, where there is neither, it shows recorded data
// (host-demo.ts) so the bundle can be looked at on its own.

// The dashboard's theme, before the first paint (index.html does this inline;
// the app's CSP has no inline scripts). A phone is dark until told otherwise.
const stored = localStorage.getItem('oc.theme')
document.documentElement.classList.toggle(
  'dark',
  stored
    ? stored === 'dark'
    : matchMedia(`(prefers-color-scheme: dark), ${PHONE_TOUCH}`).matches,
)

const phone = !!(window as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor?.isNativePlatform?.()

async function host(): Promise<Host | { signIn: () => Promise<void>; up: () => void }> {
  if (window.oc) return (await import('./host-desktop')).desktopHost(window.oc)
  if (phone) {
    const m = await import('./host-mobile')
    m.fitShell()
    // VITE_OC_DEMO: a build that shows recorded data in the real shell, to try its feel without an account.
    if (!import.meta.env.VITE_OC_DEMO) return (await m.mobileHost()) ?? { signIn: m.signIn, up: m.up }
    return { ...(await import('./host-demo')).demoHost({ base: '', platform: 'mobile' }), ...(await m.uiShell()) }
  }
  return (await import('./host-demo')).demoHost({ base: '', platform: 'desktop' })
}

// The dashboard gives the web tab its query client; the desktop has its own.
const queries = new QueryClient()

const root = createRoot(document.getElementById('root')!)
void host().then(
  (h) =>
    root.render(
      <StrictMode>
        {'signIn' in h ? (
          <SignIn signIn={h.signIn} up={h.up} />
        ) : (
          <QueryClientProvider client={queries}>
            <Surface host={h} />
            <Toaster />
          </QueryClientProvider>
        )}
      </StrictMode>,
    ),
  async (e) => {
    if (!phone) throw e
    // Without the network the page is as it should be; after anything else, the shell may go back to the one before.
    const m = await import('./host-mobile').catch(() => null)
    root.render(<Unreachable up={m && e instanceof m.NoAnswer ? m.up : undefined} />)
  },
)
