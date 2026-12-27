import { Select } from '@/components/form'
import { useIsPhone } from '../phone/context'
import { useS, useScope, useSurface } from '../hooks'
import { oneLayer } from './one-layer'

// Where home's box sends what is written in it: a new thread, or one of the bots and things. There when
// there is one to choose. A bot is started from the list (design 028 4.2); while the box starts one,
// this says so, and takes it back. On a phone it is there for that alone.

const NEW = 'new'
const BOT = 'bot'

export function StartAs() {
  const surface = useSurface()
  const phone = useIsPhone()
  const { target, targets } = useScope()
  const bot = useS((s) => s.startBot)
  const to = phone ? [] : targets
  if (!to.length && !bot) return null
  return (
    <Select
      aria-label="Send to"
      value={bot ? BOT : (target?.id ?? NEW)}
      onValueChange={(v) => v !== BOT && surface.setScope(v === NEW ? null : v)}
      options={[
        { value: NEW, label: 'New thread' },
        ...(bot ? [{ value: BOT, label: 'New bot' }] : []),
        ...(to.length ? [{ separator: true as const }, ...to.map((t) => ({ value: t.id, label: t.title }))] : []),
      ]}
      className="text-muted-foreground hover:bg-hover hover:text-foreground h-7 w-auto max-w-48 border-transparent px-2 text-xs whitespace-nowrap"
      onEscapeKeyDown={oneLayer}
    />
  )
}
