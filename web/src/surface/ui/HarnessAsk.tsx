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
