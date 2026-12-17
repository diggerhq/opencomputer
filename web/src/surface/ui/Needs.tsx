import { useA } from '../areas-hooks'
import type { Location } from '../store/location'
import { Placeholder } from './Placeholder'

// "Needs you" (design 025 section 5.4): every ask across the person's areas,
// then finished work to confirm, what was decided without asking, and what
// was answered earlier. Not built yet: this is its place and its location.
// The rows are ready for it: `s.needs` (NeedsView) holds the lists in order,
// and AskRow.tsx draws an ask (`showArea` names the area beside the work).
export function Needs({ loc }: { loc: Extract<Location, { screen: 'needs' }> }) {
  const count = useA((s) => s.needs.count)
  const finished = useA((s) => s.needs.finished.length)
  return (
    <Placeholder title="Needs you" where={loc.ask ? `ask ${loc.ask}` : undefined}>
      <p>
        {count === 0 ? 'Nothing needs you.' : count === 1 ? 'One thing needs you' : `${count} things need you`}
        {count > 0 && (finished ? `, and ${finished} finished to confirm.` : '.')} This screen lists them across every area, with their buttons. It
        is not built yet; each ask can be answered in its area.
      </p>
    </Placeholder>
  )
}
