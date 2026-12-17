import { useCallback, useState, type ReactNode } from 'react'
import { useNames, useSurface } from '../hooks'
import type { ConversationProps } from './Conversation'
import { LINK } from './pane-classes'
import { ThreadGroup } from './ThreadRows'

// What today's rows give a conversation from outside (025 §8.12.3): the names
// its lines say, the rows of the threads that joined it, and what a line's
// Undo does (A18). The conversation itself reads none of these rows.

const threads = (ids: string[]) => <ThreadGroup ids={ids} />

export function useLineActs(
  sid: string,
): Pick<ConversationProps, 'names' | 'sessions' | 'onUndo' | 'undoing'> {
  const surface = useSurface()
  const names = useNames()
  // What a track started since it was made, by the op that made it, while the
  // person is asked about it (T8u). Kept for the conversation it was asked in.
  const [asked, setAsked] = useState<{
    sid: string
    started: Record<string, string[]>
  }>({ sid, started: {} })
  const started = asked.sid === sid ? asked.started : null
  const ask = useCallback(
    (id: string, others: string[] | null) =>
      setAsked((was) => {
        const next = { ...(was.sid === sid ? was.started : {}) }
        if (others) next[id] = others
        else delete next[id]
        return { sid, started: next }
      }),
    [sid],
  )
  const onUndo = useCallback(
    (id: string) => {
      const s = surface.get()
      const op = s.rows.op.get(id)
      const others =
        op?.name === 'track.create' && op.trackId
          ? [...s.rows.place.values()]
              .filter((p) => p.trackId === op.trackId && p.id !== op.sessionId)
              .map((p) => p.id)
          : []
      if (others.length) ask(id, others)
      else surface.undo(id)
    },
    [surface, ask],
  )
  const undoing = useCallback(
    (id: string): ReactNode => {
      const more = started?.[id]
      if (!more) return null
      return (
        <>
          {` · It started ${more.length} more: `}
          <button className={LINK} onClick={() => surface.undo(id)}>
            keep {more.length === 1 ? 'it on its own' : 'them on their own'}
          </button>
          {' · '}
          <button
            className={LINK}
            onClick={() => {
              for (const other of more) surface.deleteThread(other)
              surface.undo(id)
            }}
          >
            stop and remove {more.length === 1 ? 'it' : 'them'}
          </button>
          {' · '}
          <button className={LINK} onClick={() => ask(id, null)}>
            cancel
          </button>
        </>
      )
    },
    [surface, started, ask],
  )
  return { names, sessions: threads, onUndo, undoing }
}
