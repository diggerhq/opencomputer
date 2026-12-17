import type { useAreas } from '../areas-hooks'
import type { WorkView } from '../store/area-views'
import type { MenuItem } from './MenuButton'

// A piece of work's menu: on its row and in focus.
export function workMenu(areas: ReturnType<typeof useAreas>, w: WorkView): MenuItem[] {
  const id = w.work.id
  const ended = w.state === 'ended'
  const items: MenuItem[] = [{ label: 'Focus', onSelect: () => areas.go({ screen: 'focus', work: id }) }]
  if (w.state === 'finished') items.push({ label: 'Done', onSelect: () => areas.done(id) })
  if (ended || w.lapsed) items.push({ label: 'Reopen', onSelect: () => areas.reopen(id) })
  if (!ended && !w.work.keep) items.push({ label: 'Keep', onSelect: () => areas.keep(id) })
  items.push(
    { label: 'Sessions', onSelect: () => areas.go({ screen: 'sessions', filter: { work: id } }) },
    {
      label: 'Copy link',
      onSelect: () => void navigator.clipboard?.writeText(`${location.origin}${location.pathname.replace(/\/a\/.*$/, '')}/w/${id}`),
    },
  )
  if (!ended) items.push('sep', { label: 'Drop', danger: true, onSelect: () => areas.drop(id) })
  return items
}
