import { useRef, useState } from 'react'
import { ChevronRight } from 'lucide-react'
import { cn } from '@/lib/utils'
import { useHome, useS, useSurface } from '../hooks'
import { I } from '../ui/icons'
import { heldKey, useHeld } from './held'
import { BackBar, usePath } from './kit'

// A question on its own screen (work 195): what it asks, what each answer leads to, the person's own
// words. Answered, the next one that needs them opens, or the screen goes back when none is left.

export function Question({ needId }: { needId: string }) {
  const surface = useSurface()
  const need = useS((s) => s.rows.need.get(needId))
  const home = useHome()
  const held = useHeld((s) => s.held)
  const hold = useHeld((s) => s.hold)
  const waiting = home.needsYou.filter((r) => r.kind === 'need' && !held.some((h) => h.key === heldKey(r.kind, r.id)))
  const path = usePath(need?.sessionId ?? '', need ? (home.needsYou.find((r) => r.id === needId)?.topId ?? need.sessionId) : '')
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

  if (!need || need.state !== 'open')
    return (
      <div className="absolute inset-0 flex flex-col">
        <BackBar title="Question" onBack={() => surface.back()} />
        <p className="text-muted-foreground px-6 pt-10 text-center text-sm">{need ? 'This was answered.' : 'Reading the question…'}</p>
      </div>
    )
  const opts = need.options ?? []
  const sub = waiting.length > 1 && place >= 0 ? `${place + 1} of ${waiting.length} that need you` : undefined
  return (
    <div className="absolute inset-0 flex flex-col">
      <BackBar title={path} sub={sub} onBack={() => surface.back()} />
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pt-5 pb-6">
        <h1 className="text-strong text-[1.25rem] leading-[1.3] font-semibold tracking-tight text-pretty">{need.what}</h1>
        {need.holds && <p className="text-muted-foreground mt-2 text-[0.9375rem] leading-snug">Holds {need.holds}.</p>}
        {opts.length > 0 && (
          <ul className="mt-5 flex flex-col gap-2">
            {opts.map((o, i) => (
              <li key={i}>
                <button
                  type="button"
                  onClick={() => answer(o.label, { option: i })}
                  className={cn(
                    'bg-card active:bg-pressed flex min-h-14 w-full items-center gap-3 rounded-xl border px-4 py-3 text-left outline-none transition-transform duration-100 active:scale-[0.99] motion-reduce:active:scale-100',
                    need.recommend === i ? 'border-foreground/45' : 'border-border/70',
                  )}
                >
                  <span className="min-w-0 flex-1">
                    <span className="text-strong block text-[0.9375rem] leading-5 font-semibold">
                      {o.label}
                      {need.recommend === i && <span className="text-muted-foreground ml-2 text-xs font-normal">Recommended</span>}
                    </span>
                    {o.then && <span className="text-muted-foreground mt-0.5 block text-sm leading-snug">{o.then}</span>}
                  </span>
                  <ChevronRight className="text-faint size-4 flex-none" />
                </button>
              </li>
            ))}
          </ul>
        )}
        <ul className="text-foreground mt-4 flex flex-col">
          <li>
            <button type="button" onClick={() => surface.openThread(need.sessionId, { at: need.atSeq, call: need.atCall ?? null })} className="active:bg-pressed -mx-2 flex min-h-12 w-[calc(100%+1rem)] items-center rounded-lg px-2 text-left text-[0.9375rem] outline-none">
              <span className="flex-1">See the conversation</span>
              <ChevronRight className="text-faint size-4" />
            </button>
          </li>
          {waiting.length > 1 && (
            <li>
              <button type="button" onClick={next} className="active:bg-pressed -mx-2 flex min-h-12 w-[calc(100%+1rem)] items-center rounded-lg px-2 text-left text-[0.9375rem] outline-none">
                <span className="flex-1">Later, show the next one</span>
                <ChevronRight className="text-faint size-4" />
              </button>
            </li>
          )}
        </ul>
      </div>
      <div className="flex-none border-t border-border/60 px-3 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))]">
        <div className="bg-card flex items-end gap-1 rounded-[1.375rem] border border-border/80 py-1 pr-1 pl-4">
          <textarea
            ref={box}
            rows={1}
            value={text}
            aria-label="Answer in your own words"
            placeholder={opts.length ? 'Or answer in your own words' : 'Answer in your own words'}
            onChange={(e) => setText(e.target.value)}
            className="placeholder:text-muted-foreground max-h-32 min-h-9 flex-1 resize-none bg-transparent py-2 text-base leading-5 outline-none [field-sizing:content]"
          />
          <button
            type="button"
            aria-label="Send"
            disabled={!text.trim()}
            onClick={send}
            className="bg-primary text-primary-foreground disabled:bg-pressed disabled:text-faint flex size-9 flex-none items-center justify-center rounded-full transition-colors [&_svg]:size-4"
          >
            {I.up}
          </button>
        </div>
      </div>
    </div>
  )
}
