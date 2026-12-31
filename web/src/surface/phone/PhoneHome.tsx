import { useEffect, useState } from 'react'
import { X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Pressable } from '@/components/ui/pressable'
import { cn } from '@/lib/utils'
import type { derive } from '@opencomputer/sdk/computer'
import { useS, useSurface } from '../hooks'
import { askLine, failureLine } from '../store/views'
import { choices } from '../ui/ask-choices'
import { usePath } from '../ui/home-row'
import { Receipts } from '../ui/Receipts'
import { heldKey, useAnswer, useAnswerNeed, useNeedsYou, useReply } from '../held'
import { once } from '../ui/press'

// Home on a phone (work 195, mock 3): one line and the box. What waits on the person is one pill over
// the box; pressed, it opens the questions one at a time (PhoneNeeds). Nothing else is on the screen.

export function PhoneHome({ onNeeds }: { onNeeds: () => void }) {
  const n = useNeedsYou().length
  // A reply begun here is home's: away from it, the box is for a new thread again.
  useEffect(() => () => useReply.setState({ need: null }), [])
  return (
    <div className="absolute inset-0 flex flex-col items-center px-6 pb-3">
      <div className="flex flex-1 items-center">
        <h2 className="text-foreground text-phone-hero font-semibold tracking-tight">What’s next?</h2>
      </div>
      <Receipts sid={null} className="mb-2 w-full" />
      {n > 0 && (
        <Pressable
          type="button"
          className="bg-muted text-foreground active:bg-pressed flex h-10 items-center gap-2 rounded-full px-4 text-phone-meta font-medium outline-none"
          onClick={() => once(onNeeds)}
        >
          <span className="bg-foreground size-2 rounded-full" />
          {n} need{n === 1 ? 's' : ''} you
        </Pressable>
      )}
    </div>
  )
}

// What waits on the person, one at a time: where it is from, the question, and its answers as big buttons.
export function PhoneNeeds({ onClose }: { onClose: () => void }) {
  const rows = useNeedsYou()
  const [at, setAt] = useState(0)
  const i = Math.min(at, rows.length - 1)
  const r = rows[i]
  // Answered, a question leaves the list and the next one takes its place; with none left, home is back.
  useEffect(() => {
    if (!rows.length) onClose()
  }, [rows.length, onClose])
  if (!r) return null
  return (
    <div role="dialog" aria-label="Needs you" className="bg-background absolute inset-0 z-chrome flex flex-col pt-[env(safe-area-inset-top)] pb-[max(0.75rem,env(safe-area-inset-bottom))]">
      <header className="relative flex h-12 flex-none items-center px-1">
        <Button variant="ghost" size="icon-touch" aria-label="Close" onClick={onClose}>
          <X className="size-5" />
        </Button>
        {rows.length > 1 && (
          <Pressable
            type="button"
            aria-label="Next"
            className="text-muted-foreground absolute inset-x-0 mx-auto w-fit text-phone-meta tabular-nums"
            onClick={() => setAt((i + 1) % rows.length)}
          >
            {i + 1} of {rows.length}
          </Pressable>
        )}
      </header>
      <Need key={`${r.kind}:${r.id}`} r={r} />
    </div>
  )
}

type Act = { label: string; lead?: boolean; run: () => void }

function Need({ r }: { r: derive.NeedsYouRow }) {
  const surface = useSurface()
  const answer = useAnswer()
  const answerNeed = useAnswerNeed()
  const from = usePath(r.threadId, r.topId)
  const need = useS((s) => (r.kind === 'need' ? s.rows.need.get(r.id) : undefined))
  const session = useS((s) => s.rows.session.get(r.threadId))
  const ask = r.kind === 'ask' ? session?.asks.find((a) => a.id === r.id) : undefined
  const open = () => surface.openThread(r.threadId, { at: r.atSeq, call: r.atCall }, r.kind === 'need' ? { need: r.id } : undefined)
  let text: string
  let acts: Act[] = []
  if (need) {
    text = r.what ?? need.what
    acts = (need.options ?? []).map((o, j) => ({
      label: o.label,
      lead: j === need.recommend,
      // A secret is given where its value is typed.
      run: () => (need.proposal?.kind === 'secret' && j === 0 ? open() : answerNeed(need, { option: j })),
    }))
  } else if (ask) {
    text = r.what ?? askLine(ask)
    acts = choices(ask)
      .slice(0, 3)
      .map((c) => ({ label: c.label, lead: c.primary, run: () => answer(heldKey(r.kind, r.id), c.label, () => surface.answer(r.threadId, ask.id, c.answer)) }))
  } else text = r.what ?? (r.kind === 'failure' ? (session && failureLine(session)) || 'It stopped with an error' : 'Needs you')
  // With no answer to press, the lead is to go and answer it there.
  const lead = acts.length ? acts.findIndex((a) => a.lead) : -1
  return (
    <>
      <div className="flex min-h-0 flex-1 flex-col justify-center overflow-y-auto px-6">
        <p className="text-muted-foreground mb-3 truncate text-phone-meta">{from}</p>
        <p className="text-foreground text-phone-title font-semibold tracking-tight text-pretty break-words">{text}</p>
      </div>
      <div className="flex flex-none flex-col gap-2.5 px-4 pt-4">
        {acts.map((a, j) => (
          <Choice key={j} lead={lead < 0 ? j === 0 : j === lead} onClick={() => once(a.run)}>
            {a.label}
          </Choice>
        ))}
        {acts.length ? (
          <Pressable type="button" className="text-muted-foreground h-11 text-phone-meta outline-none" onClick={() => once(open)}>
            Open thread
          </Pressable>
        ) : (
          <Choice lead onClick={() => once(open)}>
            Open thread
          </Choice>
        )}
      </div>
    </>
  )
}

function Choice({ lead, onClick, children }: { lead: boolean; onClick: () => void; children: string }) {
  return (
    <Pressable
      type="button"
      onClick={onClick}
      className={cn(
        'min-h-14 w-full rounded-full px-5 py-3 text-center text-phone font-medium text-pretty outline-none active:opacity-80',
        lead ? 'bg-foreground text-background' : 'text-foreground border-border border',
      )}
    >
      {children}
    </Pressable>
  )
}
