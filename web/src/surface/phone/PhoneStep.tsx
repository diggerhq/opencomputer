import type { ReactNode } from 'react'
import { X } from 'lucide-react'
import { cn } from '@/lib/utils'
import { useS, useSurface } from '../hooks'
import type { NextStep } from '../store/next-step'
import { pullNumber, refusalOf } from '../store/pulls'
import type { ThreadView } from '../store/views'
import { I } from '../ui/icons'
import { Rich } from '../ui/Rich'
import { useAnswerNeed } from './held'
import { Chips, Choices, type Choice } from './kit'
import { PRESS } from './press'

// The next step above a thread's box, as a phone shows it (work 195): the same step as the wide
// layout's (Tray), what it asks and then its answers as its buttons.

export function PhoneStep({ step, thread, onTurn }: { step: NextStep; thread: ThreadView; onTurn: (needId: string) => void }) {
  const surface = useSurface()
  const answer = useAnswerNeed()
  const mine = useS((s) => s.me === thread.session.owner.id)
  const pull = step.kind === 'merge' ? step.pull : null
  const refused = useS((s) => (pull ? refusalOf(pull, s.unmerged) : null))
  const merge: Choice[] = pull ? [{ label: `Merge #${pullNumber(pull)}`, pick: true, run: () => surface.merge(pull.id) }] : []

  let ask: string | null = null
  let more: string | null = refused ? `Not merged: ${refused}` : null
  let of: Choice[] = []
  let turn: ReactNode = null
  let dismiss: { label: string; run: () => void } | null = null

  if (step.kind === 'need') {
    const { need } = step
    ask = need.what
    if (need.holds) more = `Waiting on this: ${need.holds}`
    of = (need.options ?? []).map((o, i) => ({ label: o.label, then: o.then, pick: need.recommend === i, run: () => answer(need, { option: i }) }))
    if (step.of > 1)
      turn = (
        <button
          type="button"
          className={cn(PRESS, 'text-muted-foreground text-meta relative flex h-8 items-center gap-0.5 px-2 tabular-nums after:absolute after:-inset-y-1.5')}
          aria-label={`Question ${step.at + 1} of ${step.of}. Show the next`}
          onClick={() => onTurn(thread.needs[(step.at + 1) % step.of].id)}
        >
          {step.at + 1} of {step.of}
          {I.chevR}
        </button>
      )
    dismiss = { label: 'Dismiss question', run: () => surface.dismissStep(thread.id, { needId: need.id }) }
  } else if (step.kind === 'proposal') {
    const p = step.proposal
    ask = p.what ?? (p.type === 'move' ? 'This belongs with other work.' : 'A suggestion.')
    of = [
      { label: p.type === 'move' ? 'Move' : 'Accept', pick: true, run: () => surface.accept(p.id) },
      { label: p.type === 'move' ? 'Leave it' : 'Dismiss', run: () => surface.dismissProposal(p.id) },
    ]
  } else if (step.kind === 'merge') of = [...merge, { label: 'Review', run: () => surface.openResult(step.pull) }]
  else of = step.replies.map((r) => ({ label: r, run: () => surface.send(thread.id, r) }))

  const corner = (turn || (dismiss && mine)) && (
    <>
      {turn}
      {dismiss && mine && <Close label={dismiss.label} run={dismiss.run} />}
    </>
  )
  return (
    <div className="grid gap-3" data-next={step.kind} data-need={step.kind === 'need' ? step.need.id : undefined}>
      {(ask || more) && <Asked what={ask} more={more} corner={corner} />}
      {/* Writing the answer instead: the room goes to the words. */}
      {step.kind === 'replies' ? <Chips of={of} className="in-data-[keyboard]:hidden" /> : <Choices of={of} className="-mx-1.5 in-data-[keyboard]:hidden" />}
    </div>
  )
}

// What is asked, whole, above the box that answers it, under where it is from, with what closes it at
// its corner: the words go round that.
export function Asked({ what, over, more, corner }: { what: string | null; over?: string; more?: string | null; corner?: ReactNode }) {
  return (
    // Said when it changes: a question can come while the person is in the box.
    <div aria-live="polite" className="min-w-0 break-words">
      {corner && <div className="float-right -mt-1 -mr-1.5 ml-2 flex items-center">{corner}</div>}
      {over && <p className="text-muted-foreground text-meta mb-1 truncate">{over}</p>}
      {what && (
        <div className="text-strong text-[1.0625rem] leading-[1.4] font-medium tracking-[-0.011em] text-pretty">
          <Rich text={what} />
        </div>
      )}
      {more && <p className="text-muted-foreground text-meta mt-1">{more}</p>}
    </div>
  )
}

export function Close({ label, run }: { label: string; run: () => void }) {
  return (
    <button type="button" className={cn(PRESS, 'bg-fill text-muted-foreground relative flex size-7 items-center justify-center rounded-full after:absolute after:-inset-2')} aria-label={label} onClick={run}>
      <X className="size-4" />
    </button>
  )
}
