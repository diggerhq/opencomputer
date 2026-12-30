import { useState } from 'react'
import { Check, ChevronDown } from 'lucide-react'
import type { Capabilities } from '@opencomputer/sdk/computer'
import { Toggle } from '@/components/ui/toggle'
import { Button } from '@/components/ui/button'
import { PopoverTrigger } from '@/components/ui/popover'
import { cn } from '@/lib/utils'
import { keepFocus } from '../ui/press'
import { BoxPanel } from './BoxPanel'

type Model = Capabilities['models'][number]

// The model and effort on a phone (work 195): one control that says both, and one panel for both. Efforts are
// at its foot, nearest the thumb; the models scroll above them where the keyboard leaves little room.
export function PhoneSettings({ models, model, effort, onModel, onEffort, row = false }: {
  models: Model[]
  model: Model
  effort: string
  onModel: (id: string) => void
  onEffort: (effort: string) => void
  // The value of a settings row, not a tool of the box.
  row?: boolean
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
            size="sm"
            shape="pill"
            tone={row ? 'strong' : undefined}
            className="relative min-w-0 shrink gap-1.5 after:absolute after:inset-x-0 after:-inset-y-2"
            onMouseDown={keepFocus}
          >
            <span className={cn('truncate', row && 'text-sm')}>{model.name}</span>
            {/* Beside Thread and Bot, the narrowest phones have room for the model's name alone. */}
            {model.efforts.length > 1 && <span className={cn('flex-none capitalize in-data-[start-as]:max-[374px]:hidden', row ? 'text-muted-foreground text-sm' : 'text-faint')}>{effort}</span>}
            {row && <ChevronDown className="text-muted-foreground" />}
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
              size="row"
              className="justify-between"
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
            <Toggle
              key={e}
              pressed={e === effort}
              className="text-muted-foreground aria-pressed:text-strong font-normal aria-pressed:font-medium h-10 min-w-0 flex-1 px-0 capitalize"
              onPressedChange={pick(() => onEffort(e))}
            >
              {e}
            </Toggle>
          ))}
        </div>
      )}
    </BoxPanel>
  )
}
