import { useEffect, useRef } from 'react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { useIsPhone } from '../phone/context'
import { I } from './icons'
import { MEASURE } from './pane-classes'
import type { useFind } from './use-find'

export function FindBar({ find }: { find: ReturnType<typeof useFind> }) {
  const phone = useIsPhone()
  const input = useRef<HTMLInputElement>(null)
  // Opened, or ⌘F again: the caret is in it with its words picked.
  const opened = useRef(false)
  useEffect(() => {
    const el = input.current
    if (!el || (opened.current && document.activeElement === el)) return
    opened.current = true
    el.focus()
    el.select()
  }, [find.n])
  const says = !find.looked
    ? ''
    : find.count
      ? `${Math.max(find.at, 0) + 1} of ${find.count}${find.reading ? '…' : ''}`
      : find.reading
        ? 'Looking…'
        : find.part
          ? phone
            ? 'Not all read'
            : 'Could not read it all'
          : phone
            ? 'None'
            : 'Not in the messages'
  return (
    <div className={cn('animate-in fade-in-0 slide-in-from-top-1 flex-none border-b py-1.5 duration-150 max-[700px]:border-0 max-[700px]:py-0', MEASURE)} data-find-bar role="search">
      <div className="flex h-8 items-center gap-1 max-[700px]:h-10">
        <span className="text-muted-foreground mr-1.5">{I.search}</span>
        <input
          ref={input}
          aria-label="Find in this thread"
          placeholder="Find in this thread"
          enterKeyHint="search"
          autoComplete="off"
          spellCheck={false}
          className="placeholder:text-faint min-w-0 flex-1 bg-transparent text-sm outline-none max-[700px]:text-base"
          value={find.q}
          onChange={(e) => find.set(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return
            if (e.key === 'Enter') {
              e.preventDefault()
              find.step(e.shiftKey ? -1 : 1)
            } else if (e.key === 'Escape') {
              // Closes the bar, not the pane.
              e.nativeEvent.stopPropagation()
              find.close()
            }
          }}
        />
        <span className="text-muted-foreground text-meta px-2 whitespace-nowrap tabular-nums" aria-live="polite">
          {says}
          {find.count > 0 && <span className="max-[700px]:sr-only">{find.part ? ', not all read' : find.count === 1 ? ' message' : ' messages'}</span>}
        </span>
        {(
          [
            ['Previous match', I.chevUp, () => find.step(-1), !find.count],
            ['Next match', I.chevDown, () => find.step(1), !find.count],
            ['Close', I.close, find.close, false],
          ] as const
        ).map(([label, icon, act, off]) => (
          <Button
            key={label}
            variant="ghost"
            size="icon-sm"
            className="text-muted-foreground max-[700px]:size-10"
            aria-label={label}
            disabled={off}
            onClick={act}
          >
            {icon}
          </Button>
        ))}
      </div>
    </div>
  )
}
