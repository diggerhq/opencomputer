import { Fragment, useEffect, useRef, type ReactNode } from 'react'
import { Kbd } from '@/components/ui/kbd'
import { cn } from '@/lib/utils'
import { when } from './day-label'
import { spansOf } from './find-text'
import { Mk } from './Mark'
import { ResultIcon } from './ResultIcon'
import { pullRef, resultTitle } from './result-text'
import type { Found, Hit } from './use-found'

// What search found, as options of a listbox (work 193). What picking one does is the caller's, and so
// is which one Enter would take (`sel`, its id).
export function FoundList({ id, found, sel, onPick }: { id: string; found: Found; sel: string | null; onPick: (h: Hit) => void }) {
  return (
    <>
      {found.threads.length > 0 && (
        <Group name="Threads">
          {found.threads.map((h) => (
            <Option key={h.id} id={`${id}-${h.id}`} on={sel === h.id} onPick={() => onPick(h)} aside={when(h.at)}>
              <span className="flex size-3.5 flex-none items-center justify-center">
                <Mk mark={h.mark} />
              </span>
              <span className="min-w-0 truncate">
                <Hl text={h.name} words={found.words} />
              </span>
              {h.within && <span className="text-faint max-w-2/5 flex-none truncate text-xs">{h.within}</span>}
            </Option>
          ))}
        </Group>
      )}
      {found.made.length > 0 && (
        <Group name="Made">
          {found.made.map((h) => (
            <Option key={h.id} id={`${id}-${h.id}`} on={sel === h.id} onPick={() => onPick(h)} aside={pullRef(h.result)}>
              <span className="flex size-3.5 flex-none items-center justify-center">
                <ResultIcon result={h.result} />
              </span>
              <span className="min-w-0 truncate">
                <Hl text={resultTitle(h.result)} words={found.words} />
              </span>
              <span className="text-faint min-w-0 truncate text-xs max-[700px]:hidden">{h.thread}</span>
            </Option>
          ))}
        </Group>
      )}
    </>
  )
}

function Group({ name, children }: { name: string; children: ReactNode }) {
  return (
    <div role="group" aria-label={name} className="py-1">
      <div className="text-muted-foreground px-2 py-1.5 text-xs font-medium" aria-hidden>
        {name}
      </div>
      {children}
    </div>
  )
}

// One row: what it is, and at its end when or which. The one Enter takes says so.
export function Option({
  id,
  on,
  onPick,
  aside,
  children,
}: {
  id: string
  on: boolean
  onPick: () => void
  aside?: ReactNode
  children: ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (on) ref.current?.scrollIntoView?.({ block: 'nearest' })
  }, [on])
  return (
    // Its keys are the field's, which the caret never leaves.
    // eslint-disable-next-line jsx-a11y/click-events-have-key-events
    <div
      ref={ref}
      role="option"
      tabIndex={-1}
      id={id}
      aria-selected={on}
      // The caret stays in the field.
      onMouseDown={(e) => e.preventDefault()}
      onClick={onPick}
      className={cn(
        'flex min-h-8 cursor-default items-center gap-2.5 rounded-md px-2 py-1.5 text-sm select-none max-[700px]:min-h-11',
        on ? 'bg-row-selected text-strong' : 'hover:bg-row-hover',
      )}
    >
      {children}
      <span className="text-faint ml-auto flex-none pl-2 text-xs tabular-nums" aria-hidden={on || undefined}>
        {on && <Kbd className="max-[700px]:hidden">↩</Kbd>}
        {aside && <span className={cn(on && 'min-[701px]:hidden')}>{aside}</span>}
      </span>
    </div>
  )
}

// Text with the words looked for marked.
function Hl({ text, words }: { text: string; words: string[] }) {
  const spans = spansOf(text, words)
  return (
    <>
      {spans.map(([from, to], i) => (
        <Fragment key={from}>
          {text.slice(i ? spans[i - 1][1] : 0, from)}
          <mark className="text-strong rounded-[2px] bg-[color-mix(in_oklab,var(--live)_16%,transparent)]">{text.slice(from, to)}</mark>
        </Fragment>
      ))}
      {text.slice(spans.length ? spans[spans.length - 1][1] : 0)}
    </>
  )
}
