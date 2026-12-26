import { useMemo, useState, type ReactNode } from 'react'
import { THREAD_DEPTH_MAX, type OpRow } from '@opencomputer/sdk/computer'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { useS, useSurface, useThread } from '../hooks'
import { LATELY_MS, receipts, routeView, type RouteEdit, type RouteView } from '../store/routes'
import { lookOf } from '../store/passage'
import { I } from './icons'
import { Mk } from './Mark'
import { ToPicker } from './ToPicker'

// What the person sent Elsewhere (work 182): where each message went and why, a way there, and Not
// that. One for a thread that more people read waits for the person's yes. One about their threads
// themselves says what was changed, with its Undo, and what waits for their yes.

// A passage sent with Look at this (work 194) is those words, without the address the agent needs.
function said(text: string): string {
  const look = lookOf(text)
  return look ? ['Look at this', look.passage].filter(Boolean).join('\n') : text
}

// In the conversation it was written in, the message itself, which stays and says so under its words.
export function SentElsewhere({ op }: { op: OpRow }) {
  const r = useMemo(() => routeView(op), [op])
  const [now] = useState(Date.now)
  const settled = r.state === 'sent' || r.state === 'arranged'
  return (
    <div className="bg-foreground/[4.5%] dark:bg-muted/50 w-fit max-w-180 min-w-72 rounded-lg px-3.5 py-2.5">
      <div className={cn('text-reading text-muted-foreground break-words whitespace-pre-wrap', settled && 'line-clamp-6')}>{said(r.text)}</div>
      <div className="text-meta mt-2 flex flex-wrap items-start gap-x-3 gap-y-1 border-t pt-2">
        <Status r={r} sid={r.from} />
        <Actions r={r} sid={r.from} late={settled && now - r.at > LATELY_MS} />
      </div>
    </div>
  )
}

// Above the box, for one whose own conversation is not on screen.
export function Receipts({ sid, className = 'mx-[max(1rem,calc(50%-22.5rem))] mt-2' }: { sid: string | null; className?: string }) {
  const surface = useSurface()
  const ops = useS((s) => s.rows.op)
  const seen = useS((s) => s.routesSeen)
  const [now] = useState(Date.now)
  const shown = useMemo(() => receipts(ops.values(), sid, seen, now), [ops, sid, seen, now])
  if (!shown.length) return null
  return (
    <div className={`${className} flex flex-none flex-col gap-1`}>
      {shown.map((r) => (
        <div key={r.id} className="bg-muted/50 text-meta flex flex-wrap items-start gap-x-2 gap-y-1 rounded-lg px-3 py-2">
          <div className="min-w-48 flex-1">
            <div className="text-muted-foreground truncate">“{said(r.text)}”</div>
            <Status r={r} sid={sid} />
          </div>
          <Actions r={r} sid={sid}>
            {r.state !== 'confirm' && (
              <Button variant="ghost" size="icon-sm" className="text-muted-foreground size-7" aria-label="Dismiss" onClick={() => surface.dropRoute(r.id)}>
                {I.x}
              </Button>
            )}
          </Actions>
        </div>
      ))}
    </div>
  )
}

const useUndone = (r: RouteView): boolean => useS((s) => !!r.edit?.op && !!s.rows.op.get(r.edit.op)?.undoneBy)

// What stands before the name of the thread it went to. `parent`: what that one is under. `source`: the name of the one it was written in.
function wentTo(r: RouteView, sid: string | null, parent: string | null, source: string | undefined): string {
  if (r.forked) return sid === r.from ? 'Forked from here: ' : `Forked from ${source || 'a thread'}: `
  if (!r.started) return 'Went to '
  return r.from && parent === r.from ? 'New thread under this: ' : 'New thread: '
}

function Status({ r, sid }: { r: RouteView; sid: string | null }) {
  const surface = useSurface()
  const undone = useUndone(r)
  const to = useThread(r.to)
  const here = useThread(r.from)
  const asks = r.state === 'confirm'
  return (
    <div className="min-w-48 flex-1" role="status">
      {r.state === 'arranged' && r.edit ? (
        <Arranged edit={r.edit} undone={undone} />
      ) : r.to && r.state !== 'asking' ? (
        <>
          <button type="button" className="block max-w-full truncate text-left" onClick={() => surface.openThread(r.to!)}>
            <span className="text-muted-foreground">
              {asks ? 'Send to ' : wentTo(r, sid, to?.parent ?? null, here?.title)}
            </span>
            <span className="font-medium underline-offset-2 hover:underline">{to?.title || 'a thread'}</span>
            {asks && <span className="text-muted-foreground">?</span>}
          </button>
          <div className="text-muted-foreground">
            {asks ? 'Others can read that thread' : r.why}
            {!asks && r.waits && <span className="block">It reads this when its current work is done</span>}
          </div>
        </>
      ) : (
        <div className="text-muted-foreground flex items-center gap-2">
          <Mk mark="working" small />
          Finding its thread…
        </div>
      )}
    </div>
  )
}

// `sid`: the conversation it is drawn in. `late`: it is history, which is not sent on.
function Actions({ r, sid, late, children }: { r: RouteView; sid: string | null; late?: boolean; children?: ReactNode }) {
  const surface = useSurface()
  const undone = useUndone(r)
  const from = useThread(r.from)
  const own = useS((s) => !!r.from && s.rows.session.get(r.from)?.owner.id === s.me)
  // Its files are not where a thread of the app could have a copy (org/actor.ts `forkable`).
  const inSlack = useS((s) => !!r.from && s.rows.session.get(r.from)?.origin.type === 'slack')
  if (r.state === 'asking' || late) return null
  return (
    <div className="-my-0.5 ml-auto flex items-center gap-1">
      {r.state === 'confirm' && (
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
        canFork={!!from && !!own && !inSlack}
        canNest={!!from && !!own && from.depth < THREAD_DEPTH_MAX}
      />
      {children}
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
