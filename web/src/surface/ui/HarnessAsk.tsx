import { useMemo } from 'react'
import type { Ask } from '@opencomputer/sdk/computer'
import { useAreas } from '../areas-hooks'
import { SurfaceContext } from '../hooks'
import type { Surface } from '../store/surface-store'
import { AskBlock } from './AskBlock'

// A harness ask of a session (an approval, a plan, a secret, a question),
// drawn by the conversation's own `AskBlock`, so approving is the same act
// on every screen. `AskBlock` reads its acts from today's surface; here they
// are the areas store's, and nothing else of today's surface is reachable.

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

export function HarnessAsk({ ask }: { ask: Ask }) {
  const areas = useAreas()
  const surface = useMemo(
    () =>
      ({
        me: areas.me,
        answer: (sid: string, askId: string, answer: Parameters<Surface['answer']>[2]) => void areas.answerSession(sid, askId, answer),
        dismissAsk: (sid: string, askId: string) => void areas.answerSession(sid, askId, null),
        setSecret: (sid: string, name: string, secret: { value: string; file: boolean }) => areas.setSecret(sid, name, secret),
      }) as unknown as Surface,
    [areas],
  )
  return (
    <SurfaceContext.Provider value={surface}>
      <AskBlock ask={ask} />
    </SurfaceContext.Provider>
  )
}
