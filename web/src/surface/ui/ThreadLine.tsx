import { Button } from '@/components/ui/button'
import { Kbd } from '@/components/ui/kbd'
import { cn } from '@/lib/utils'
import { useS, useSurface } from '../hooks'
import { pinsOf, type ThreadView } from '../store/views'
import { I } from './icons'
import { Mk } from './Mark'
import { MenuButton, type MenuItem } from './MenuButton'
import { UNDER } from './pane-classes'
import { keepItem } from './thread-acts'

// Under the text box: what is done with the thread itself, apart from the next message, whose own
// controls are in the box (design 026 4.3, work 198). Done is quiet here, also when the agent thinks
// the thread is finished: then it only turns darker and says so. On a phone Keep in list and Copy link
// are in the menu (`WIDE`, `NARROW`).

// Shown on the line from here up, and in its menu below.
export const WIDE = 'phone:hidden'
export const NARROW = 'wide:hidden'

// In a phone's foot (work 195): on the box's edges, the foot's own space under it, and out of the way of the keyboard.
const IN_FOOT = 'in-data-[foot]:mx-0 in-data-[foot]:mt-0.5 in-data-[foot]:-mb-1.5 in-data-[foot]:in-data-[keyboard]:hidden'

// The line is as tall as its buttons before it has one: Done giving way to Stop must not let the
// conversation above grow and shrink back, which takes a reader at its end off it.
const TALL = 'pointer-coarse:min-h-11'

export function ThreadLine({
  thread,
  working,
  menu,
  onDone,
  onStop,
  fixed = false,
}: {
  thread: ThreadView
  working: boolean
  menu: () => MenuItem[]
  onDone: () => void
  // Stops the agent the page talks to: on a bot's page that is the reader's conversation, never the bot itself.
  onStop: () => void
  // Neither done nor brought back here: another person's chat, or a bot closed for good.
  fixed?: boolean
}) {
  const surface = useSurface()
  // Read here so the button follows a pin made elsewhere, on another device too.
  const sid = thread.id
  const pinned = useS((s) => pinsOf(s.rows, s.me).includes(sid))
  const keep = fixed ? null : keepItem(surface, thread)
  const proposed = thread.proposals.some((p) => p.type === 'done')
  return (
    <div role="group" aria-label="This thread" className={cn(UNDER, TALL, IN_FOOT)} data-thread-line>
      {fixed && !working ? null : thread.done ? (
        <Button key="back" variant="ghost" size="meta" onClick={() => surface.reopen(sid)}>
          {I.reopen}Bring back
        </Button>
      ) : working ? (
        // The word stands where Done was, so a click meant for Done does not stop the agent.
        <>
          <span className="flex items-center gap-1.5 pr-1 pl-2">
            <Mk mark="working" small />
            Working
          </span>
          <Button key="stop" variant="ghost" size="meta" onClick={onStop}>
            {I.stop}Stop
          </Button>
        </>
      ) : (
        <>
          <Button key="done" data-done variant="ghost" size="meta" tone={proposed ? 'strong' : undefined} onClick={onDone}>
            {I.check}Done
            <Kbd className="phone:hidden pointer-coarse:hidden @max-[25rem]:hidden">⌘E</Kbd>
          </Button>
          {proposed && (
            <span className="text-faint min-w-0 truncate">
              <span className={WIDE}>The agent thinks this is finished</span>
              <span className={NARROW}>looks finished</span>
            </span>
          )}
        </>
      )}
      <span className="flex-1" />
      {keep && (
        <Button variant="ghost" size="meta" className={WIDE} onClick={keep.onSelect}>
          {pinned ? I.unpin : I.keep}
          {keep.label}
        </Button>
      )}
      {surface.canLink && (
        <Button variant="ghost" size="meta" className={WIDE} onClick={() => surface.copyLink({ thread: sid })}>
          {I.link}Copy link
        </Button>
      )}
      <MenuButton items={menu} />
    </div>
  )
}
