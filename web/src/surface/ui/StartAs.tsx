import { Select } from '@/components/form'
import { useList, useS, useScope, useSurface } from '../hooks'
import { oneLayer } from './one-layer'

// What the box that starts things does with what is written in it: a new thread, a new bot (design 028
// 4.1), or, with `targets`, a message to one of the bots and things.

const NEW = 'new'
const BOT = 'bot'

export function StartAs({ targets }: { targets?: boolean }) {
  const surface = useSurface()
  const target = useScope()
  const bot = useS((s) => s.startBot)
  const { bots, things } = useList()
  const to = targets ? [...bots, ...things] : []
  return (
    <Select
      value={(targets && target?.id) || (bot ? BOT : NEW)}
      onValueChange={(v) => (v === BOT ? surface.setStartBot() : surface.setScope(v === NEW ? null : v))}
      options={[
        { value: NEW, label: 'New thread' },
        { value: BOT, label: 'New bot' },
        ...(to.length ? [{ separator: true as const }, ...to.map((t) => ({ value: t.id, label: t.title || 'Untitled' }))] : []),
      ]}
      className="text-muted-foreground hover:bg-hover hover:text-foreground h-7 w-auto max-w-48 border-transparent px-2 text-xs whitespace-nowrap"
      onEscapeKeyDown={oneLayer}
    />
  )
}
