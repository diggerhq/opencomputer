import { Select } from '@/components/form'
import { useS, useSurface } from '../hooks'
import { oneLayer } from './one-layer'

// Who can open a thread started from home's box or the palette (work 221): the organization by default, or its owner alone. Sharing
// gives access, not presence: a teammate sees it only in their list's Team view, and nothing tells them of it.

const ORG = 'org'
const ME = 'me'

const PICKER =
  'text-muted-foreground hover:bg-hover hover:text-foreground h-7 w-auto border-transparent px-2 text-xs whitespace-nowrap'

export function StartVisibility() {
  const surface = useSurface()
  const personal = useS((s) => s.startPersonal)
  return (
    <Select
      aria-label="Who can open it"
      value={personal ? ME : ORG}
      onValueChange={(v) => surface.setStartPersonal(v === ME)}
      options={[
        { value: ORG, label: 'Team', hint: 'your organization can open it' },
        { value: ME, label: 'Personal', hint: 'only you' },
      ]}
      className={PICKER}
      onEscapeKeyDown={oneLayer}
    />
  )
}
