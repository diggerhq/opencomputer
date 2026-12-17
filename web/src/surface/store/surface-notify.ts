import type { Host } from '../host'
import { blockedIn } from './blocked'
import type { ListView } from './views'

// Notifying outside the app (work 171 §3.3, item 9): only a new block is
// announced (R27), and the badge counts the threads that are blocked.
export function blockNotifier(host: Pick<Host, 'notify' | 'badge'>) {
  let blockedBefore: Set<string> | null = null
  return (l: ListView, synced: boolean) => {
    const now = blockedIn(l)
    if (blockedBefore && synced)
      for (const [id, b] of now)
        if (!blockedBefore.has(id))
          host.notify({
            threadId: id,
            askId: b.askId,
            title: b.title,
            body: b.body,
            choices: b.approval
              ? [
                  { id: 'allow', label: 'Allow' },
                  { id: 'deny', label: 'Deny' },
                ]
              : undefined,
          })
    if (!blockedBefore || blockedBefore.size !== now.size) host.badge(now.size)
    blockedBefore = new Set(now.keys())
  }
}
