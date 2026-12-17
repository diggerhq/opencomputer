import { cn } from '@/lib/utils'
import { STATE_WORD, type SessionState } from '../store/session-lines'
import { WorkMark } from './WorkMark'

// A session's state in the in-depth view (design 025 section 5.6): a mark and
// its word. Each mark has its own shape, so none is told apart by colour
// alone: a breathing dot (running, the work's own mark), an amber ring
// (stuck), a filled amber dot (needs an answer), a red cross (failed), a
// faint ring (idle) and a small square (stopped).

const TEXT: Record<SessionState, string> = {
  running: 'text-[var(--live,#1264A3)]',
  stuck: 'text-status-pending',
  asking: 'text-status-pending',
  failed: 'text-status-error',
  idle: 'text-muted-foreground',
  stopped: 'text-faint',
}

export function SessionMark({ state, className }: { state: SessionState; className?: string }) {
  if (state === 'running') return <WorkMark mark="working" small className={className} />
  return (
    <span className={cn('inline-flex size-3.5 flex-none items-center justify-center', className)} aria-hidden>
      {state === 'failed' ? (
        <svg viewBox="0 0 8 8" className="text-status-error size-2" aria-hidden>
          <path d="M1 1l6 6M7 1L1 7" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
        </svg>
      ) : (
        <span
          className={cn(
            'inline-block',
            state === 'stuck' && 'size-[8px] rounded-full shadow-[inset_0_0_0_1.75px_var(--status-pending)]',
            state === 'asking' && 'bg-status-pending size-[7px] rounded-full',
            state === 'idle' && 'size-[7px] rounded-full opacity-70 shadow-[inset_0_0_0_1.25px_var(--faint)]',
            state === 'stopped' && 'bg-faint size-[6px] rounded-[1px] opacity-60',
          )}
        />
      )}
    </span>
  )
}

// The mark and its word, as the state column shows it.
export function SessionStateCell({ state }: { state: SessionState }) {
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
      <SessionMark state={state} />
      <span className={cn(TEXT[state], state !== 'idle' && state !== 'stopped' && 'font-medium')}>{STATE_WORD[state]}</span>
    </span>
  )
}
