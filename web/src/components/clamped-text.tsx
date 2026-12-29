import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

/** Text cut after three lines, with a way to read the rest where there is more. */
export function ClampedText({ children }: { children: ReactNode }) {
  const text = useRef<HTMLSpanElement>(null)
  const [cut, setCut] = useState(false)
  const [whole, setWhole] = useState(false)
  useEffect(() => {
    const el = text.current
    if (!el || whole) return
    const measure = () => setCut(el.scrollHeight > el.clientHeight + 1)
    measure()
    const seen = new ResizeObserver(measure)
    seen.observe(el)
    return () => seen.disconnect()
  }, [whole, children])
  return (
    <>
      <span
        ref={text}
        className={cn(
          'block break-words',
          whole ? 'whitespace-pre-wrap' : 'line-clamp-3',
        )}
      >
        {children}
      </span>
      {cut || whole ? (
        <Button
          type="button"
          variant="link"
          size="meta"
          aria-expanded={whole}
          onClick={(event) => {
            // It stands in a row that is pressed as a whole.
            event.preventDefault()
            setWhole(!whole)
          }}
        >
          {whole ? 'Show less' : 'Read all of it'}
        </Button>
      ) : null}
    </>
  )
}
