import { useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { cn } from '@/lib/utils'
import { Rich } from '../Rich'

const focus = (el: HTMLElement | null) => el?.focus()

/** The Doc the new bot starts from: cut short until it is asked for, and changed here for the new bot only. */
export function DocPart({
  text,
  onChange,
  changed,
  editing,
  setEditing,
}: {
  text: string
  onChange: (text: string) => void
  /** Set when the bot's Doc is no longer the one shown here. `onTake` is null until the new one is here. */
  changed: {
    edited: boolean
    onTake: (() => void) | null
    onKeep: () => void
  } | null
  editing: boolean
  setEditing: (editing: boolean) => void
}) {
  const box = useRef<HTMLDivElement>(null)
  const [whole, setWhole] = useState(false)
  const [cut, setCut] = useState(false)
  useEffect(() => {
    const el = box.current
    if (el && !whole) setCut(el.scrollHeight > el.clientHeight + 1)
  }, [text, whole, editing])
  const lines = text.trim().split('\n').length
  const notice = changed ? (
    <div
      role="status"
      className="bg-status-pending-bg dark:bg-status-pending/25 mb-2 rounded-lg px-3 py-2 text-xs text-pretty"
    >
      <p>
        {changed.edited
          ? 'The bot’s Doc changed after you began. Below is what you wrote.'
          : 'The bot’s Doc changed after you opened this. Below is the one from before.'}
      </p>
      <div className="mt-1.5 flex flex-wrap gap-2">
        <Button
          size="sm"
          variant="outline"
          phone="act"
          disabled={!changed.onTake}
          onClick={() => changed.onTake?.()}
        >
          Use the new one
        </Button>
        <Button
          size="sm"
          variant="outline"
          phone="act"
          onClick={changed.onKeep}
        >
          {changed.edited ? 'Keep mine' : 'Keep this one'}
        </Button>
      </div>
    </div>
  ) : null
  if (editing)
    return (
      <div className="px-2">
        {notice}
        <Textarea
          ref={focus}
          aria-label="What it will know"
          className="text-meta max-h-80 min-h-40 font-mono"
          value={text}
          onChange={(e) => onChange(e.target.value)}
        />
        <div className="mt-1.5 flex items-center gap-2">
          <Button size="sm" variant="outline" onClick={() => setEditing(false)}>
            Done editing
          </Button>
          <span className="text-muted-foreground text-xs">
            Only the new bot’s Doc changes.
          </span>
        </div>
      </div>
    )
  return (
    <div className="px-2">
      {notice}
      {text.trim() ? (
        <div
          ref={box}
          className={cn(
            'bg-muted/40 relative rounded-lg border px-3 py-2.5 text-sm',
            !whole && 'max-h-21 overflow-hidden',
          )}
        >
          <Rich text={text} />
          {cut && !whole ? (
            <div className="from-background/0 to-background absolute inset-x-0 bottom-0 h-10 bg-linear-to-b" />
          ) : null}
        </div>
      ) : (
        <p className="text-muted-foreground rounded-lg border border-dashed px-3 py-3 text-xs text-pretty">
          Its Doc is empty, so it starts knowing only its name. Write what it
          should do and what it should know.
        </p>
      )}
      <div className="mt-1.5 -ml-2 flex items-center gap-1">
        {cut || whole ? (
          <Button
            size="sm"
            variant="ghost"
            aria-expanded={whole}
            onClick={() => setWhole(!whole)}
          >
            {whole ? 'Show less' : `Read all ${lines} lines`}
          </Button>
        ) : null}
        <Button size="sm" variant="ghost" onClick={() => setEditing(true)}>
          {text.trim() ? 'Edit' : 'Write it'}
        </Button>
      </div>
    </div>
  )
}
