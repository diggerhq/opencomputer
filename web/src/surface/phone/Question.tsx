import { useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { useHome, useS, useSurface } from '../hooks'
import { BackToList } from '../ui/BackToList'
import { usePath } from '../ui/home-row'
import { I } from '../ui/icons'
import { HD } from '../ui/pane-classes'
import { Rich } from '../ui/Rich'
import { heldKey, useAnswer, useHeld } from './held'

// A question on its own screen (work 195): what it asks, what each answer leads to, the person's own
// words. Answered, the next one that needs them opens, or the screen goes back when none is left.

export function Question({ needId }: { needId: string }) {
  const surface = useSurface()
  const need = useS((s) => s.rows.need.get(needId))
  const home = useHome()
  const held = useHeld((s) => s.held)
  const hold = useAnswer()
  const waiting = home.needsYou.filter((r) => r.kind === 'need' && !held.includes(heldKey(r.kind, r.id)))
  const sid = need?.sessionId ?? ''
  const path = usePath(sid, home.needsYou.find((r) => r.id === needId)?.topId ?? sid)
  const [text, setText] = useState('')
  const box = useRef<HTMLTextAreaElement>(null)
  const place = waiting.findIndex((r) => r.id === needId)

  const next = () => {
    const after = waiting.filter((r) => r.id !== needId)
    const n = after[place >= 0 && place < after.length ? place : 0]
    if (n) surface.openQuestion(n.id, { replace: true })
    else surface.back()
  }
  const answer = (label: string, a: { option: number } | { text: string }) => {
    hold(heldKey('need', needId), label, () => surface.answerNeed(needId, a))
    next()
  }
  const send = () => {
    const t = text.trim()
    if (!t) return
    box.current?.blur()
    setText('')
    answer(t.length > 28 ? `${t.slice(0, 26).trimEnd()}…` : t, { text: t })
  }

  const open = need?.state === 'open'
  const opts = need?.options ?? []
  return (
    <div className="absolute inset-0 flex flex-col pt-[env(safe-area-inset-top)]">
      <div className={HD}>
        <BackToList />
        <span className="text-reading min-w-0 flex-1 truncate font-medium">{need ? path : 'Question'}</span>
        {open && waiting.length > 1 && place >= 0 && (
          <Button variant="ghost" className="text-muted-foreground text-meta min-h-11 gap-0.5 px-2 font-normal tabular-nums" aria-label={`Question ${place + 1} of ${waiting.length}. Show the next`} onClick={next}>
            {place + 1} of {waiting.length}
            {I.chevR}
          </Button>
        )}
      </div>
      {!open ? (
        <p className="text-muted-foreground px-4 pt-3">{need ? 'This was answered.' : 'Reading the question…'}</p>
      ) : (
        <>
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pt-3 pb-6">
            <div className="text-lg leading-snug font-medium tracking-tight text-pretty">
              <Rich text={need.what} />
            </div>
            {need.holds && <p className="text-muted-foreground mt-1.5">Waiting on this: {need.holds}</p>}
            {opts.length > 0 && (
              <div className="mt-5 flex flex-col gap-2">
                {opts.map((o, i) => (
                  <Button
                    key={i}
                    variant="outline"
                    className={cn('h-auto min-h-11 flex-col items-stretch gap-0.5 px-3.5 py-2.5 text-left whitespace-normal', need.recommend === i && 'border-foreground/40 dark:border-foreground/40')}
                    onClick={() => answer(o.label, { option: i })}
                  >
                    <span className="flex items-baseline gap-3">
                      <span className="text-reading min-w-0 flex-1 leading-snug">{o.label}</span>
                      {need.recommend === i && <span className="text-faint flex-none text-xs font-normal">Recommended</span>}
                    </span>
                    {o.then && <span className="text-muted-foreground font-normal">{o.then}</span>}
                  </Button>
                ))}
              </div>
            )}
            <Button variant="ghost" className="text-muted-foreground mt-2 -ml-2.5 min-h-11 gap-1 font-normal" onClick={() => surface.openThread(need.sessionId, { at: need.atSeq, call: need.atCall ?? null })}>
              See the conversation
              {I.chevR}
            </Button>
          </div>
          {/* The composer's frame, one line until there is more. */}
          <div className="bg-card focus-within:border-input shadow-raised mx-3 mt-2 mb-[max(0.75rem,env(safe-area-inset-bottom))] flex flex-none items-end gap-1 rounded-xl border p-1.5 transition-[border-color] duration-150">
            <textarea
              ref={box}
              rows={1}
              value={text}
              aria-label="Answer in your own words"
              placeholder={opts.length ? 'Or answer in your own words…' : 'Answer in your own words…'}
              onChange={(e) => setText(e.target.value)}
              // 16 px: iOS zooms the page into a smaller box.
              className="placeholder:text-muted-foreground field-sizing-content max-h-36 min-h-8 flex-1 resize-none bg-transparent px-2.5 py-1 text-base outline-none"
            />
            <Button size="icon" variant={text.trim() ? 'default' : 'secondary'} className="relative rounded-full after:absolute after:-inset-1.5" aria-label="Send" disabled={!text.trim()} onClick={send}>
              {I.up}
            </Button>
          </div>
        </>
      )}
    </div>
  )
}
