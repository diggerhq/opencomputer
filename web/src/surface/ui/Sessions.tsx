import { useA } from '../areas-hooks'
import { workTitle } from '../store/area-views'
import type { Location } from '../store/location'
import { Placeholder } from './Placeholder'

// The in-depth view (design 025 section 5.6): every session as a table,
// filtered to an area or a piece of work, with a transcript beside it. Not
// built yet: this is its place and its location
// (`{ screen: 'sessions', filter: { area?, work? }, session? }`).
export function Sessions({ loc }: { loc: Extract<Location, { screen: 'sessions' }> }) {
  const work = useA((s) => (loc.filter.work ? s.rows.work.get(loc.filter.work) : undefined))
  const area = useA((s) => (loc.filter.area ? s.rows.area.get(loc.filter.area) : undefined))
  const total = useA((s) => s.rows.session.size)
  const where = loc.filter.work ? workTitle(work) : (area?.name ?? 'everything')
  return (
    <Placeholder title="Sessions" where={where}>
      <p>
        Every session behind {loc.filter.work ? 'this work' : area ? 'this area' : 'your areas'}, what each is doing, and its transcript
        {loc.session ? ` (open: ${loc.session})` : ''}. It is not built yet; {total} sessions are held here.
      </p>
    </Placeholder>
  )
}
