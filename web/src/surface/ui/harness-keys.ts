import type { Ask } from '@opencomputer/sdk/computer'

// What the keys of "Needs you" take on a harness ask of a session (HarnessAsk.tsx).

export const isPlan = (ask: Ask) => ask.approval?.toolName === 'ExitPlanMode'

// What `1` to `4` take on a harness ask, in `AskBlock`'s order. A plan, a
// secret and a question are opened first; their keys are "open".
export type HarnessKey = { decision: 'allow' | 'deny' | 'always'; label: string } | { open: true; label: string }

export function harnessKeys(ask: Ask): HarnessKey[] {
  if (ask.kind === 'approval' && !isPlan(ask)) {
    const always = typeof ask.approval?.alwaysAllows === 'string' && ask.approval.alwaysAllows
    return [
      { decision: 'allow', label: 'Allow' },
      ...(always ? [{ decision: 'always' as const, label: 'Always allow for this session' }] : []),
      { decision: 'deny', label: "Don't allow" },
    ]
  }
  return [{ open: true, label: 'Open' }]
}
