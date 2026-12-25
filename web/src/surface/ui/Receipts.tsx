import { useMemo, useState } from 'react'
import { THREAD_DEPTH_MAX } from '@opencomputer/sdk/computer'
import { Button } from '@/components/ui/button'
import { useS, useSurface, useThread } from '../hooks'
import { receipts, type RouteEdit, type RouteView } from '../store/routes'
import { I } from './icons'
import { Mk } from './Mark'
import { ToPicker } from './ToPicker'

// What was sent Elsewhere from this conversation (work 182): where each message went and why, a way
// there, and Not that. One for a thread that more people read waits here for the person's yes. One
// about their threads themselves says what was changed, with its Undo, and what waits for their yes.
export function Receipts({ sid, className = 'mx-[max(1rem,calc(50%-22.5rem))] mt-2' }: { sid: string | null; className?: string }) {
  const ops = useS((s) => s.rows.op)
  const seen = useS((s) => s.routesSeen)
  const [now] = useState(Date.now)
  const shown = useMemo(() => receipts(ops.values(), sid, seen, now), [ops, sid, seen, now])
  if (!shown.length) return null
  return (
    <div className={`${className} flex flex-none flex-col gap-1`}>
      {shown.map((r) => (
        <Receipt key={r.id} r={r} sid={sid} />
      ))}
    </div>
  )
}

function Receipt({ r, sid }: { r: RouteView; sid: string | null }) {
  const surface = useSurface()
  const undone = useS((s) => !!r.edit?.op && !!s.rows.op.get(r.edit.op)?.undoneBy)
  const to = useThread(r.to)
  const from = useThread(r.from)
  const title = to?.title || r.text
  const own = useS((s) => !!r.from && s.rows.session.get(r.from)?.owner.id === s.me)
  const asks = r.state === 'confirm'
  return (
    <div className="bg-muted/50 text-meta flex flex-wrap items-start gap-x-2 gap-y-1 rounded-lg px-3 py-2">
      <Mk mark="working" small className="mt-1.5" />
      <div className="min-w-48 flex-1" role="status">
        {r.state === 'arranged' && r.edit ? (
          <Arranged edit={r.edit} undone={undone} />
        ) : r.to && r.state !== 'asking' ? (
          <>
            <button type="button" className="block max-w-full truncate text-left" onClick={() => surface.openThread(r.to!)}>
              <span className="text-muted-foreground">
                {asks ? 'Send to ' : r.started ? (r.from && to?.parent === r.from ? 'New thread under this: ' : 'New thread: ') : 'Sent to '}
              </span>
              <span className="font-medium underline-offset-2 hover:underline">{title}</span>
              {asks && <span className="text-muted-foreground">?</span>}
            </button>
            {asks ? (
              <div className="text-muted-foreground">
                {r.from !== sid && <span className="block truncate">“{r.text}”</span>}
                Others can read that thread
              </div>
            ) : (
              <div className="text-muted-foreground">
                {r.why}
                {r.waits && <span className="block">It reads this when its current work is done</span>}
              </div>
            )}
          </>
        ) : (
          <>
            <div className="truncate">{r.text}</div>
            <div className="text-muted-foreground">Finding where it belongs…</div>
          </>
        )}
      </div>
      {r.state !== 'asking' && (
        <div className="ml-auto flex items-center gap-1">
          {asks && (
            <Button size="sm" className="h-7 px-2.5 text-xs" onClick={() => surface.confirmRoute(r.id)}>
              Send
            </Button>
          )}
          {r.state === 'arranged' && r.edit?.op && !undone && (
            <Button variant="ghost" size="sm" className="text-muted-foreground h-7 px-2 text-xs font-normal" onClick={() => surface.undo(r.edit!.op!)}>
              Undo
            </Button>
          )}
          <ToPicker
            label={undone ? 'Send it to…' : undefined}
            from={r.from}
            onPick={(where) => surface.correctRoute(r, where)}
            onPicked={() => sid && document.querySelector<HTMLElement>(`[data-draft="t:${sid}"]`)?.focus()}
            canNest={!!from && !!own && from.depth < THREAD_DEPTH_MAX}
          />
          {!asks && (
            <Button variant="ghost" size="icon-sm" className="text-muted-foreground size-7" aria-label="Dismiss" onClick={() => surface.dropRoute(r.id)}>
              {I.x}
            </Button>
          )}
        </div>
      )}
    </div>
  )
}

function Arranged({ edit, undone }: { edit: RouteEdit; undone: boolean }) {
  return (
    <>
      {edit.did && (
        <div className={undone ? 'text-muted-foreground' : 'font-medium'}>
          {edit.did}
          {undone && ' · undone'}
        </div>
      )}
      {edit.offers.map((o) => (
        <Offer key={o.proposalId} {...o} />
      ))}
      {edit.left && <div className="text-muted-foreground">{edit.left}</div>}
    </>
  )
}

// A change that waits for the person's yes: a proposal like any other, which its thread shows too.
function Offer({ proposalId, kind, what }: RouteEdit['offers'][number]) {
  const surface = useSurface()
  const state = useS((s) => s.rows.proposal.get(proposalId)?.state)
  return (
    <div className="flex flex-wrap items-center gap-x-2">
      <span className={state === 'open' ? 'min-w-0' : 'text-muted-foreground min-w-0'}>
        {state === 'accepted' && '✓ '}
        {what}
        {state === 'open' && '?'}
      </span>
      {state === 'open' && (
        <Button size="sm" className="h-6 px-2 text-xs" onClick={() => surface.accept(proposalId)}>
          {kind === 'done' ? 'Mark done' : 'Move'}
        </Button>
      )}
    </div>
  )
}
