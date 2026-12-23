import { Button } from '@/components/ui/button'
import { useSurface } from '../hooks'
import type { TrackView } from '../store/views'
import { ACTS, BLOCK, COMPOSER } from './pane-classes'
import { Composer } from './Composer'
import { Conversation } from './Conversation'
import { LiveStatus } from './LiveStatus'
import { Mk } from './Mark'
import { ProposalButtons } from './ProposalButtons'
import { Rich } from './Rich'
import { SettingsPickers } from './SettingsPickers'

// A track's conversation: its agent's turns, its proposals, and the composer.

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
  return (
    <>
      <Conversation
        sid={track.agentSession}
        trackId={tid}
        id="kconv"
        anchor="end"
      >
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
      </Conversation>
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
