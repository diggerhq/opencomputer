// The mic in the box (design 035): what is said is written into the draft as it is heard; a second press stops.
import { Mic, Square } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover'
import { cn } from '@/lib/utils'
import { useSurface } from '../hooks'
import { keepFocus } from '../ui/press'
import { Tip } from '../ui/Tip'
import { clockOf, useNow } from './call-store'
import { KeyForm } from './CallPanel'
import { Dictation, heardPart } from './dictation'
import { asksForKey, NEEDS_KEY, setVoiceKey } from './live'

const BARS = 5
const QUIET = Array<number>(BARS).fill(0)

export function DictateButton({ draftKey, className, big = false }: { draftKey: string; className?: string; big?: boolean }) {
  const surface = useSurface()
  const [phase, setPhase] = useState<'idle' | 'connecting' | 'live'>('idle')
  // The last few levels heard, newest last: the meter beside the clock.
  const [levels, setLevels] = useState<number[]>(QUIET)
  const [started, setStarted] = useState(0)
  const [asking, setAsking] = useState(false)
  const run = useRef<Dictation | null>(null)
  // What this dictation has put in the box, so the next words replace it rather than repeat it.
  const wrote = useRef('')

  useEffect(() => () => run.current?.cancel(), [])

  const begin = () => {
    wrote.current = ''
    setLevels(QUIET)
    const d = new Dictation({
      onState: (s, why) => {
        if (run.current !== d) return
        if (s === 'live') setStarted(Date.now())
        if (s === 'connecting' || s === 'live') setPhase(s)
        else {
          setPhase('idle')
          run.current = null
          if (why === NEEDS_KEY) setAsking(true)
          else if (s === 'failed') surface.toast({ text: why ?? 'Dictation stopped.', tone: 'error' })
        }
      },
      onText: (heard) => {
        // What this dictation wrote so far is replaced, so the box holds what was there and the words after it.
        const draft = surface.get().drafts[draftKey] ?? ''
        const base = wrote.current && draft.endsWith(wrote.current) ? draft.slice(0, draft.length - wrote.current.length) : draft
        wrote.current = heardPart(base, heard)
        surface.setDraft(draftKey, base + wrote.current)
      },
      onLevel: (l) => setLevels((ls) => [...ls.slice(1 - BARS), l]),
    }, (path, init) => surface.host.api.fetch(path, init))
    run.current = d
    void d.start()
  }

  const press = () => {
    const d = run.current
    // Off at once on the press: the last words land after it.
    if (d && !d.finishing) {
      d.stop()
      setPhase('idle')
      return
    }
    d?.cancel()
    if (asksForKey()) setAsking(true)
    else begin()
  }

  const on = phase !== 'idle'
  const now = useNow(phase === 'live')
  return (
    <Popover open={asking} onOpenChange={setAsking}>
      <PopoverAnchor asChild>
        <span className={cn('inline-flex', className)}>
          <Tip label={on ? 'Stop dictating' : 'Dictate'}>
            {on ? (
              // Listening, as Grok shows it: stop, the time, and a meter that moves with the voice.
              <Button
                variant="secondary"
                size={big ? 'default' : 'sm'}
                shape="pill"
                aria-label="Stop dictating"
                aria-pressed
                data-dictate={phase}
                onMouseDown={keepFocus}
                onClick={press}
              >
                <Square className="size-2.5 fill-current" />
                <span className="text-strong text-left tabular-nums">
                  {phase === 'live' ? clockOf(started, now) : '00:00'}
                </span>
                <span className="flex h-3 items-center gap-0.5" aria-hidden>
                  {levels.map((l, i) => (
                    <span
                      key={i}
                      className={cn('bg-muted-foreground w-0.5 rounded-full transition-[height] duration-100', phase === 'connecting' && 'animate-pulse')}
                      style={{ height: `${Math.max(2, Math.min(12, 2 + l * 40))}px` }}
                    />
                  ))}
                </span>
              </Button>
            ) : (
              <Button
                variant="secondary"
                size={big ? 'icon' : 'icon-sm'}
                shape="pill"
                aria-label="Dictate"
                aria-pressed={false}
                data-dictate={phase}
                onMouseDown={keepFocus}
                onClick={press}
              >
                <Mic />
              </Button>
            )}
          </Tip>
        </span>
      </PopoverAnchor>
      <PopoverContent align="end" className="w-80 p-0">
        <KeyForm
          action="Dictate"
          onCancel={() => setAsking(false)}
          onKey={(k) => {
            setVoiceKey(k)
            setAsking(false)
            begin()
          }}
        />
      </PopoverContent>
    </Popover>
  )
}
