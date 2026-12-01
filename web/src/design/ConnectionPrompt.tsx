import { useState } from 'react'
import { Button } from '@/components/ui/button'

// PROTOTYPE. The pattern for a missing connection: ask in the thread.
// The button does not start OAuth. Proposals only.

export function ConnectionPrompt() {
  const [hidden, setHidden] = useState(false)
  if (hidden) return null
  return (
    <div
      role="status"
      data-prototype="connection-prompt"
      className="border-border bg-card mx-[max(1rem,calc(50%-22.5rem))] mb-3 rounded-lg border px-4 py-3 shadow-raised"
    >
      <p className="text-sm font-medium">Connect GitHub to continue</p>
      <p className="text-muted-foreground mt-1 max-w-prose text-sm leading-6">
        This thread is ready to open a pull request. Connect GitHub for the
        organization here. You stay in this thread, and the credential is not
        pasted into the chat.
      </p>
      <div className="mt-3 flex items-center gap-2">
        <Button type="button" size="sm">
          Connect GitHub
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          onClick={() => setHidden(true)}
        >
          Not now
        </Button>
      </div>
    </div>
  )
}
