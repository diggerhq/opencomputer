// The mic in the box (design 035): what is said is written into the draft as it is heard; a second press stops.
import { Mic } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover'
import { cn } from '@/lib/utils'
import { useSurface } from '../hooks'
import { keepFocus } from '../ui/press'
import { Tip } from '../ui/Tip'
import { KeyForm } from './CallPanel'
import { Dictation, heardPart } from './dictation'
import { setVoiceKey, voiceKey } from './live'

export function DictateButton({ draftKey }: { draftKey: string }) {
  const surface = useSurface()
  const [phase, setPhase] = useState<'idle' | 'connecting' | 'live'>('idle')
  const [level, setLevel] = useState(0)
  const [asking, setAsking] = useState(false)
  const run = useRef<Dictation | null>(null)
  // What this dictation has put in the box, so the next words replace it rather than repeat it.
  const wrote = useRef('')

  useEffect(() => () => run.current?.cancel(), [])

  const begin = (key: string) => {
    wrote.current = ''
    const d = new Dictation(key, {
      onState: (s, why) => {
        if (s === 'connecting' || s === 'live') setPhase(s)
        else {
          setPhase('idle')
          if (run.current === d) run.current = null
          if (s === 'failed') surface.toast({ text: why ?? 'Dictation stopped.', tone: 'error' })
        }
      },
      onText: (heard) => {
        // What this dictation wrote so far is replaced, so the box holds what was there and the words after it.
        const draft = surface.get().drafts[draftKey] ?? ''
        const base = wrote.current && draft.endsWith(wrote.current) ? draft.slice(0, draft.length - wrote.current.length) : draft
        wrote.current = heardPart(base, heard)
        surface.setDraft(draftKey, base + wrote.current)
      },
      onLevel: setLevel,
    })
    run.current = d
    void d.start()
  }

  const press = () => {
    if (run.current) return run.current.stop()
    const key = voiceKey()
    if (key) begin(key)
    else setAsking(true)
  }

  const on = phase !== 'idle'
  return (
    <Popover open={asking} onOpenChange={setAsking}>
      <PopoverAnchor asChild>
        <span className="inline-flex">
          <Tip label={on ? 'Stop dictating' : 'Dictate'}>
            <Button
              variant={on ? 'default' : 'secondary'}
              size="icon-sm"
              shape="pill"
              aria-label={on ? 'Stop dictating' : 'Dictate'}
              aria-pressed={on}
              data-dictate={phase}
              onMouseDown={keepFocus}
              onClick={press}
              className={cn(phase === 'connecting' && 'opacity-60')}
            >
              <Mic
                className="transition-transform"
                style={on ? { transform: `scale(${1 + Math.min(level * 2, 0.35)})` } : undefined}
              />
            </Button>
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
            begin(k.trim())
          }}
        />
      </PopoverContent>
    </Popover>
  )
}
