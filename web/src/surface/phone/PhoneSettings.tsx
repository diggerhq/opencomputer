import { useState } from 'react'
import { Check } from 'lucide-react'
import type { Capabilities } from '@opencomputer/sdk/computer'
import { Button } from '@/components/ui/button'
import { PopoverTrigger } from '@/components/ui/popover'
import { cn } from '@/lib/utils'
import { keepFocus } from '../ui/press'
import { BoxPanel } from './BoxPanel'

type Model = Capabilities['models'][number]

// The model and effort on a phone (work 195): one control that says both, and one panel for both. Efforts are
// at its foot, nearest the thumb; the models scroll above them where the keyboard leaves little room.
export function PhoneSettings({ models, model, effort, onModel, onEffort }: {
  models: Model[]
  model: Model
  effort: string
  onModel: (id: string) => void
  onEffort: (effort: string) => void
}) {
  const [open, setOpen] = useState(false)
  const pick = (run: () => void) => () => {
    run()
    setOpen(false)
  }
  return (
    <BoxPanel
      open={open}
      onOpenChange={setOpen}
      label="Model and effort"
      trigger={
        <PopoverTrigger asChild>
          <Button
            variant="ghost"
            data-settings
            aria-label={`Model ${model.name}, effort ${effort}`}
            className="text-muted-foreground data-[state=open]:bg-hover relative h-8 min-w-0 shrink gap-1.5 rounded-full px-2.5 text-xs font-normal after:absolute after:-inset-y-1.5 after:inset-x-0"
            onMouseDown={keepFocus}
          >
            <span className="truncate">{model.name}</span>
            {model.efforts.length > 1 && <span className="text-faint flex-none capitalize">{effort}</span>}
          </Button>
        </PopoverTrigger>
      }
    >
      {models.length > 1 && (
        <div role="group" aria-label="Model" className="min-h-0 overflow-y-auto overscroll-contain">
          {models.map((m) => (
            <Button
              key={m.id}
              ref={m.id === model.id ? (el) => el?.scrollIntoView({ block: 'nearest' }) : undefined}
              variant="ghost"
              aria-pressed={m.id === model.id}
              className="h-10 w-full justify-between rounded-lg px-3 font-normal"
              onClick={pick(() => onModel(m.id))}
            >
              {m.name}
              {m.id === model.id && <Check className="text-muted-foreground" />}
            </Button>
          ))}
        </div>
      )}
      {model.efforts.length > 1 && (
        <div role="group" aria-label="Effort" className={cn('flex flex-none', models.length > 1 && 'mt-1.5 border-t pt-1.5')}>
          {model.efforts.map((e) => (
            <Button
              key={e}
              variant="ghost"
              aria-pressed={e === effort}
              className={cn('h-10 min-w-0 flex-1 rounded-lg px-0 font-normal capitalize', e === effort ? 'bg-foreground/10 text-strong font-medium' : 'text-muted-foreground')}
              onClick={pick(() => onEffort(e))}
            >
              {e}
            </Button>
          ))}
        </div>
      )}
    </BoxPanel>
  )
}
