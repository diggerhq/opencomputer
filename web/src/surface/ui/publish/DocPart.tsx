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
  editing,
  setEditing,
}: {
  text: string
  onChange: (text: string) => void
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
  if (editing)
    return (
      <div className="px-2">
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
