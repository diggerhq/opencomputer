import { Select } from '@/components/form'
import { useIsPhone } from '../phone/context'
import { useS, useScope, useSurface } from '../hooks'
import { oneLayer } from './one-layer'
import { focusDraft } from './start-thread'

// What home's box does with what is written in it: starts a thread, starts a bot (design 028 4.2), or
// tells one of the bots and things. Those are not offered on a phone, which opens them from the list.

const NEW = 'new'
const BOT = 'bot'

export function StartAs() {
  const surface = useSurface()
  const phone = useIsPhone()
  const { target, targets } = useScope()
  const bot = useS((s) => s.startBot)
  const to = phone ? [] : targets
  return (
    <Select
      aria-label="Start or send to"
      value={bot ? BOT : (target?.id ?? NEW)}
      onValueChange={(v) => (v === BOT ? surface.setStartBot() : surface.setScope(v === NEW ? null : v))}
      options={[
        { value: NEW, label: 'New thread' },
        { value: BOT, label: 'New bot', hint: 'looks after something' },
        ...(to.length ? [{ separator: true as const }, ...to.map((t) => ({ value: t.id, label: t.title }))] : []),
      ]}
      className="text-muted-foreground hover:bg-hover hover:text-foreground phone:relative phone:after:absolute phone:after:inset-x-0 phone:after:-inset-y-2 h-7 w-auto max-w-48 border-transparent px-2 text-xs whitespace-nowrap"
      onEscapeKeyDown={oneLayer}
      // Chosen, it is written next. A phone's keyboard comes up only at a tap on the box.
      onCloseAutoFocus={(e) => {
        if (phone) return
        e.preventDefault()
        focusDraft('new')
      }}
    />
  )
}
