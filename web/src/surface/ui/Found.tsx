import { Fragment, useEffect, useRef, type ReactNode } from 'react'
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
            <Option key={h.id} id={`${id}-${h.id}`} on={sel === h.id} onPick={() => onPick(h)} mark={<Mk mark={h.mark} />} aside={when(h.at)}>
              <span className="min-w-0 truncate">
                <Hl text={h.name} words={found.words} />
              </span>
              {h.within && <span className="text-faint max-w-2/5 flex-none truncate text-xs max-[700px]:hidden">{h.within}</span>}
            </Option>
          ))}
        </Group>
      )}
      {found.made.length > 0 && (
        <Group name="Made">
          {found.made.map((h) => (
            <Option key={h.id} id={`${id}-${h.id}`} on={sel === h.id} onPick={() => onPick(h)} mark={<ResultIcon result={h.result} />} aside={pullRef(h.result)}>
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
    <div role="group" aria-label={name} className="not-first:mt-2">
      {children}
    </div>
  )
}

// One row: its mark, what it is, and at its end when or which. The one Enter takes is filled.
export function Option({
  id,
  on,
  onPick,
  mark,
  aside,
  className,
  children,
}: {
  id: string
  on: boolean
  onPick: () => void
  mark: ReactNode
  aside?: ReactNode
  className?: string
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
        'flex min-h-10 cursor-default items-center gap-3 rounded-lg px-3 py-2 text-sm select-none max-[700px]:min-h-12',
        on ? 'bg-row-selected text-strong' : 'hover:bg-row-hover',
        className,
      )}
    >
      <span className="text-muted-foreground flex size-4 flex-none items-center justify-center [&_svg]:size-4">{mark}</span>
      {children}
      {aside && <span className="text-faint ml-auto flex-none pl-3 text-xs tabular-nums">{aside}</span>}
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
          <mark className="text-strong bg-transparent font-semibold">{text.slice(from, to)}</mark>
        </Fragment>
      ))}
      {text.slice(spans.length ? spans[spans.length - 1][1] : 0)}
    </>
  )
}
