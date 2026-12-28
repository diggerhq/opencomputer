import { useEffect, useState, type ReactNode } from 'react'
import { Button } from '@/components/ui/button'

// The phone app signed out (work 195): one button, to the system browser and
// back. Nothing else is shown, so nothing of anyone's work is on screen here.
// `up` tells the shell that the page works, signed in or not (host-mobile.ts).
export function SignIn({ signIn, up }: { signIn: () => Promise<void>; up: () => void }) {
  useEffect(up, [up])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const go = async () => {
    setBusy(true)
    setError(null)
    try {
      await signIn()
      location.replace('/')
    } catch (e) {
      const m = e instanceof Error ? e.message : ''
      setError(m === 'closed' ? null : 'Could not sign in. Try again.')
      setBusy(false)
    }
  }
  return (
    <Front line="Your threads, and what waits on you.">
      <Button size="touch" className="w-full max-w-72" disabled={busy} onClick={() => void go()}>
        {busy ? 'Signing in…' : 'Sign in'}
      </Button>
      <p className="text-muted-foreground h-5" role="status">
        {error}
      </p>
    </Front>
  )
}

/** Signed in, but the app opened without reaching the edge. */
export function Unreachable({ up }: { up?: () => void }) {
  useEffect(() => up?.(), [up])
  return (
    <Front line="Could not connect.">
      <Button size="touch" className="w-full max-w-72" onClick={() => location.replace('/')}>
        Try again
      </Button>
    </Front>
  )
}

function Front({ line, children }: { line: string; children: ReactNode }) {
  return (
    <div className="surface bg-background text-foreground fixed inset-0 flex flex-col items-center justify-center gap-6 px-8 pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] text-sm antialiased">
      <img src="./favicon.svg" alt="" className="size-14 rounded-xl" />
      <div className="flex flex-col items-center gap-1.5 text-center">
        <h1 className="text-base font-medium">OpenComputer</h1>
        <p className="text-muted-foreground">{line}</p>
      </div>
      {children}
    </div>
  )
}
