import { List } from '../ui/List'
import { useKeptScroll } from './context'

// The app's list, as a screen of its own (work 195).
export function PhoneThreads() {
  const ref = useKeptScroll('threads', (el) => el.querySelector('[data-slot="surface-list"]'))
  return (
    <div ref={ref} className="absolute inset-0 -mx-0.5 flex flex-col">
      <List />
    </div>
  )
}
