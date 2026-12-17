import { useMemo } from 'react'
import { Button } from '@/components/ui/button'
import { useS, useSurface } from '../hooks'
import type { Joined, LinesScope } from '../store/transcript'
import type { TrackView } from '../store/views'
import { ACTS, BLOCK, COMPOSER } from './pane-classes'
import { Composer } from './Composer'
import { Conversation } from './Conversation'
import { useLineActs } from './line-acts'
import { LiveStatus } from './LiveStatus'
import { Mk } from './Mark'
import { ProposalButtons } from './ProposalButtons'
import { Rich } from './Rich'
import { SettingsPickers } from './SettingsPickers'

// A track's conversation: its agent's turns, its proposals, and the composer.

const NONE: Joined[] = []

// Each of a track's threads, at the moment it joined: its latest move into the
// track, else its start. The same array until one of them changes.
function useJoined(tid: string): Joined[] {
  const ops = useS((s) => s.rows.op)
  const places = useS((s) => s.rows.place)
  const sessions = useS((s) => s.rows.session)
  const said = useMemo(() => {
    const moved = new Map<string, number>()
    for (const op of ops.values()) {
      const a = op.args as { sid?: string; trackId?: string | null }
      if (
        op.name === 'thread.place' &&
        a.sid &&
        a.trackId === tid &&
        !op.undoneBy
      )
        moved.set(a.sid, Math.max(moved.get(a.sid) ?? 0, op.at))
    }
    const out: Joined[] = []
    for (const p of places.values()) {
      if (p.trackId !== tid) continue
      const s = sessions.get(p.sessionId)
      if (!s || s.role) continue
      const m = moved.get(p.sessionId)
      const at = m ? new Date(m).toISOString() : s.createdAt
      if (at) out.push({ id: p.sessionId, at })
    }
    return JSON.stringify(out)
  }, [ops, places, sessions, tid])
  return useMemo(() => {
    const joined = JSON.parse(said) as Joined[]
    return joined.length ? joined : NONE
  }, [said])
}

// `onThreads`: the "waiting on you" pill opens the side pane's Threads.
export function TrackActivity({
  track,
  onThreads,
}: {
  track: TrackView
  onThreads: () => void
}) {
  const surface = useSurface()
  const tid = track.id
  const blocks = track.proposals.filter((p) => p.type !== 'edit')
  const waiting = track.threads.filter((t) => t.mark === 'blocked').length
  const sid = track.agentSession
  // The track's lines, in its agent's conversation.
  const lines = useMemo<LinesScope>(
    () => ({ of: 'area', session: sid, area: tid }),
    [sid, tid],
  )
  const joined = useJoined(tid)
  const acts = useLineActs(sid)
  const foot = (
    <>
      {blocks.map((p) => (
        <div key={p.id} className={BLOCK}>
          <Rich
            text={
              p.what ??
              (p.type === 'done' ? 'This looks done.' : 'A suggestion')
            }
          />
          <div className={ACTS}>
            {p.type === 'done' ? (
              <>
                <Button size="sm" onClick={() => surface.accept(p.id)}>
                  Done
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    surface.trackKeep(tid, true)
                    surface.dismissProposal(p.id)
                  }}
                >
                  Keep open
                </Button>
              </>
            ) : (
              <ProposalButtons p={p} />
            )}
          </div>
        </div>
      ))}
      {waiting > 0 && (
        // Sits with the activity when the thread is short, and stays in
        // view once the conversation is long enough to scroll.
        <div className="flex justify-center pt-2">
          <button
            className="bg-status-pending-bg border-status-pending/25 hover:border-status-pending/50 text-meta inline-flex h-7 items-center gap-2 rounded-full border px-3 transition-colors outline-none focus-visible:underline"
            onClick={onThreads}
          >
            <Mk mark="blocked" small />
            {waiting === 1 ? '1 thread waits' : `${waiting} threads wait`} on
            you
          </button>
        </div>
      )}
    </>
  )
  return (
    <>
      <Conversation
        sid={sid}
        lines={lines}
        joined={joined}
        {...acts}
        foot={foot}
        id="kconv"
        anchor="end"
      />
      <LiveStatus sid={track.agentSession} />
      <Composer
        draftKey={`k:${tid}`}
        placeholder="Ask this track to start a thread or update the doc"
        onSend={(text, e) =>
          surface.send(track.agentSession, text, {
            now: e.meta,
            draftKey: `k:${tid}`,
          })
        }
        className={COMPOSER}
        tools={
          track.agent &&
          !track.agent.origin.slack && (
            <SettingsPickers
              value={{
                model: track.agent.settings.model ?? undefined,
                effort: track.agent.settings.effort ?? undefined,
              }}
              onChange={(p) => surface.setSettings(track.agentSession, p)}
            />
          )
        }
      />
    </>
  )
}
