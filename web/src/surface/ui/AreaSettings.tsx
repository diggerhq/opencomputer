import { useA } from '../areas-hooks'
import type { Location } from '../store/location'
import { Placeholder } from './Placeholder'

// An area's settings (design 025 section 5.2, "Area settings"): its name,
// what it is held to, its instructions, its notes, and Archive. Not built
// yet: this is its place and its location (`{ screen: 'settings', area }`).
export function AreaSettings({ loc }: { loc: Extract<Location, { screen: 'settings' }> }) {
  const area = useA((s) => s.rows.area.get(loc.area))
  return (
    <Placeholder title="Settings" where={area?.name}>
      <p>The area's name, what it is held to, the instructions its sessions start with, and its notes. It is not built yet.</p>
      {area?.heldTo && <p className="mt-2">Held to: {area.heldTo}</p>}
    </Placeholder>
  )
}
