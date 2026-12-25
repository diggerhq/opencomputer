import { List } from '../ui/List'
import { useKeptScroll } from './context'

// The app's list, as a screen of its own (work 195).
export function PhoneThreads() {
  const ref = useKeptScroll('threads', (el) => el.querySelector('[data-slot="surface-list"]'))
  return (
    <div ref={ref} className="absolute inset-0 flex flex-col pt-[calc(0.5rem+env(safe-area-inset-top))]">
      <List />
    </div>
  )
}
