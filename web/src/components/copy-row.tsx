import { useState, type ReactNode } from 'react'
import { Check, Copy, Eye, EyeOff } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useCopy } from '@/lib/use-copy'
import { cn } from '@/lib/utils'

/**
 * A mono code row with copy-to-clipboard (inline "Copied", not a toast).
 * Set `maskable` for secrets — adds a reveal toggle and masks the value while
 * hidden. `transform` wraps the value for display + copy (e.g. a full command).
 */
export function CopyRow({
  value,
  transform,
  maskable = false,
  className,
  onCopy,
}: {
  value: string
  transform?: (s: string) => string
  maskable?: boolean
  className?: string
  /** Called once the value is on the clipboard. */
  onCopy?: () => void
}) {
  const [revealed, setRevealed] = useState(!maskable)

  const shown =
    maskable && !revealed ? '•'.repeat(Math.min(value.length, 32)) : value
  const displayText = transform ? transform(shown) : shown
  const copyText = transform ? transform(value) : value
  const [copied, copy] = useCopy(copyText, onCopy)

  return (
    <div
      className={cn(
        'bg-panel-2 flex items-center gap-2 rounded-md border px-3 py-2',
        className,
      )}
    >
      <code className="text-foreground text-mono flex-1 font-mono break-all [font-variant-ligatures:none]">
        {displayText}
      </code>
      {maskable ? (
        <Button
          variant="ghost"
          size="xs"
          onClick={() => setRevealed((r) => !r)}
          aria-label={revealed ? 'Hide' : 'Reveal'}
        >
          {revealed ? (
            <EyeOff className="size-3.5" />
          ) : (
            <Eye className="size-3.5" />
          )}
        </Button>
      ) : null}
      <Button variant="ghost" size="xs" onClick={copy}>
        <CopyLabel copied={copied} />
      </Button>
    </div>
  )
}

/**
 * A command people copy and run, on one line however long: the lead line
 * carries the Copy button so the command gets the row's full width, and a
 * screen too narrow for it scrolls sideways rather than break it mid-word.
 */
export function CopyCommand({
  value,
  lead,
  onCopy,
}: {
  value: string
  /** What to do with it, beside the Copy button. */
  lead: ReactNode
  /** Called once the value is on the clipboard. */
  onCopy?: () => void
}) {
  const [copied, copy] = useCopy(value, onCopy)
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <p>{lead}</p>
        <Button variant="ghost" size="xs" onClick={copy}>
          <CopyLabel copied={copied} />
        </Button>
      </div>
      <code className="bg-panel-2 text-foreground text-2xs block overflow-x-auto rounded-md border px-3 py-2 font-mono whitespace-nowrap [font-variant-ligatures:none]">
        {value}
      </code>
    </div>
  )
}

export function CopyLabel({ copied }: { copied: boolean }) {
  return (
    <>
      {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
      {copied ? 'Copied' : 'Copy'}
    </>
  )
}

/**
 * Copy in the top right corner of what it copies (a code block, a diagram),
 * shown on hover. The parent is `group/copy relative`. A touch screen has no
 * hover: there it is always shown, or `below` the block's corner when it would
 * lie on the first line; the parent is then `flex flex-col` too.
 */
export function CopyOver({
  value,
  label,
  below = false,
}: {
  value: string
  label: string
  below?: boolean
}) {
  const [copied, copy] = useCopy(value)
  return (
    <div
      className={cn(
        'bg-background/80 rounded-button-sm absolute top-1.5 right-1.5 flex opacity-0 transition-opacity group-hover/copy:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100',
        below &&
          '[@media(hover:none)]:static [@media(hover:none)]:mt-1 [@media(hover:none)]:self-end [@media(hover:none)]:bg-transparent',
      )}
    >
      <Button variant="ghost" size="xs" onClick={copy} aria-label={label}>
        <CopyLabel copied={copied} />
      </Button>
    </div>
  )
}
