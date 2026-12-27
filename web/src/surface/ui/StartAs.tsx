import { useRef } from 'react'
import { Select } from '@/components/form'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { useIsPhone } from '../phone/context'
import { useS, useScope, useSurface } from '../hooks'
import { oneLayer } from './one-layer'
import { keepFocus } from './press'
import { focusDraft } from './start-thread'

// What home's box does with what is written in it: starts a thread, starts a bot (design 028 4.2), or
// tells one of the bots and things. A phone opens those from the list, so there the two ways to start
// stand side by side, and the keyboard stays up as they are pressed.

const NEW = 'new'
const BOT = 'bot'

export function StartAs() {
  const surface = useSurface()
  const phone = useIsPhone()
  const { target, targets } = useScope()
  const bot = useS((s) => s.startBot)
  const choose = (v: string) => surface.setScope(v === NEW || v === BOT ? null : v, v === BOT)
  const chosen = useRef(false)
  if (phone)
    return (
      <ToggleGroup type="single" size="sm" spacing={0.5} aria-label="Start" value={bot ? BOT : NEW} onValueChange={(v) => v && choose(v)}>
        {[
          { value: NEW, label: 'Thread' },
          { value: BOT, label: 'Bot' },
        ].map((o) => (
          <ToggleGroupItem
            key={o.value}
            value={o.value}
            className="text-muted-foreground data-[state=on]:text-strong relative px-1.5 font-normal after:absolute after:inset-x-0 after:-inset-y-2 data-[state=on]:font-medium"
            onMouseDown={keepFocus}
          >
            {o.label}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
    )
  return (
    <Select
      aria-label="Start or send to"
      value={bot ? BOT : (target?.id ?? NEW)}
      onValueChange={(v) => {
        chosen.current = true
        choose(v)
      }}
      options={[
        { value: NEW, label: 'New thread' },
        { value: BOT, label: 'New bot', hint: 'looks after something' },
        ...(targets.length ? [{ separator: true as const }, ...targets.map((t) => ({ value: t.id, label: t.title }))] : []),
      ]}
      className="text-muted-foreground hover:bg-hover hover:text-foreground h-7 w-auto max-w-48 border-transparent px-2 text-xs whitespace-nowrap"
      onEscapeKeyDown={oneLayer}
      // Chosen, it is written next. Closed without a choice, focus stays on the picker.
      onCloseAutoFocus={(e) => {
        if (!chosen.current) return
        chosen.current = false
        e.preventDefault()
        focusDraft('new')
      }}
    />
  )
}
