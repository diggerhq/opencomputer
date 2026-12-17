import { useA } from '../areas-hooks'
import { workTitle } from '../store/area-views'
import type { Location } from '../store/location'
import { Placeholder } from './Placeholder'

// Focus (design 025 section 5.5): one conversation, a work's or an area's
// own, with its standing beside it. Not built yet: this is its place and its
// two locations (`{ screen: 'focus', work }` and `{ screen: 'focus', area }`).
// The conversation itself comes from the seam cut in today's thread pane.
export function Focus({ loc }: { loc: Extract<Location, { screen: 'focus' }> }) {
  const work = useA((s) => ('work' in loc ? s.rows.work.get(loc.work) : undefined))
  const area = useA((s) => s.rows.area.get('area' in loc ? loc.area : (work?.areaId ?? '')))
  const name = 'work' in loc ? workTitle(work) : `${area?.name ?? 'This area'}'s conversation`
  return (
    <Placeholder title="Focus" where={name}>
      <p>
        The whole conversation with {'work' in loc ? 'this work' : 'this area'}, and where it stands. It is not built yet; the last exchange shows
        above the box in {area?.name ?? 'its area'}.
      </p>
    </Placeholder>
  )
}
