import { useEffect, useRef, useState } from 'react'
import type { ResultRow } from '@opencomputer/sdk/computer'
import { Button } from '@/components/ui/button'
import { Kbd } from '@/components/ui/kbd'
import { Textarea } from '@/components/ui/textarea'
import { cn } from '@/lib/utils'
import { useSurface } from '../hooks'
import { I } from './icons'
import { commentMessage, frameMessage, pickLabel, type Pick } from './preview-comment'
import { resultTitle } from './result-text'
import { Tip } from './Tip'

// A preview the agent started (the `preview` tool), live in the thread page's side
// column, beside the conversation. Comment: the person clicks an element or drags over
// an area of the page, writes what to change, and it goes to the agent that runs the
// preview as a message naming the place (preview-comment.ts). Picking is done by a
// script the previews Worker adds to framed pages (managed-agents
// src/previews/annotate.ts); a page that did not load it (its CSP, an old Worker)
// shows the button disabled.

export function PreviewPanel({ preview }: { preview: ResultRow }) {
  const surface = useSurface()
  const frame = useRef<HTMLIFrameElement>(null)
  const box = useRef<HTMLTextAreaElement>(null)
  const origin = originOf(preview.ref)
  // Where the page is now, once the script said; `null` until it has.
  const [at, setAt] = useState<string | null>(null)
  const [picking, setPicking] = useState(false)
  const [pick, setPick] = useState<Pick | null>(null)
  const [text, setText] = useState('')
  const [n, setN] = useState(0)
  const stopped = preview.state === 'stopped'

  useEffect(() => {
    const on = (e: MessageEvent) => {
      if (e.source !== frame.current?.contentWindow || e.origin !== origin) return
      const m = frameMessage(e.data)
      if (!m) return
      if (m.oc === 'ready' || m.oc === 'moved') setAt(m.url)
      else if (m.oc === 'off') setPicking(false)
      else if (m.oc === 'picked') {
        setPicking(false)
        setPick(m.pick)
      }
    }
    window.addEventListener('message', on)
    return () => window.removeEventListener('message', on)
  }, [origin])

  // What was picked is commented on at once: the box takes the keys.
  useEffect(() => {
    if (pick) box.current?.focus()
  }, [pick])

  const tell = (m: object) => origin && frame.current?.contentWindow?.postMessage(m, origin)
  const comment = (on: boolean) => {
    setPicking(on)
    if (on) setPick(null)
    tell({ oc: 'comment', on })
  }
  const send = () => {
    if (!pick || !text.trim()) return
    surface.send(preview.sessionId, commentMessage(pick, text))
    setPick(null)
    setText('')
  }
  const reload = () => {
    setAt(null)
    setPicking(false)
    setN(n + 1)
  }
  const shown = at ?? preview.ref
  const path = shown.startsWith(origin ?? '\0') ? shown.slice(origin!.length) || '/' : shown

  if (!origin) return <p className="text-muted-foreground p-4 text-sm">This preview has no web address.</p>
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-preview={preview.id}>
      <div className="flex flex-none items-center gap-1 border-b px-2 pb-2">
        <Tip label="Reload">
          <Button variant="ghost" size="icon-sm" aria-label="Reload" onClick={reload}>
            {I.reload}
          </Button>
        </Tip>
        <div className="bg-accent text-muted-foreground text-meta flex h-7 min-w-0 flex-1 items-center gap-2 rounded-md px-2.5" title={shown}>
          <span className={cn('size-1.5 flex-none rounded-full', stopped ? 'bg-muted-foreground/40' : 'bg-[var(--live)]')} />
          <span className="text-foreground truncate select-text">{path}</span>
        </div>
        <Tip
          label={
            at ? (
              <>
                Point at something on the page and tell the agent what to change<Kbd>Esc</Kbd>
              </>
            ) : (
              'Commenting starts once the page has loaded'
            )
          }
        >
          <Button
            variant={picking ? 'secondary' : 'ghost'}
            size="sm"
            disabled={!at}
            aria-pressed={picking}
            onClick={() => comment(!picking)}
          >
            {I.comment}
            Comment
          </Button>
        </Tip>
        <Tip label="Open in browser">
          <Button variant="ghost" size="icon-sm" aria-label="Open in browser" onClick={() => surface.openExternal(shown)}>
            {I.out}
          </Button>
        </Tip>
      </div>
      <div className="relative flex min-h-0 flex-1 flex-col">
        <iframe
          key={n}
          ref={frame}
          className="min-h-0 w-full flex-1 border-0 bg-white"
          src={preview.ref}
          title={resultTitle(preview)}
          onLoad={() => tell({ oc: 'ping' })}
        />
        {pick && (
          <form
            className="bg-popover shadow-popover absolute inset-x-2 bottom-2 flex flex-col gap-2 rounded-lg border p-2.5"
            data-preview-comment
            onSubmit={(e) => {
              e.preventDefault()
              send()
            }}
          >
            <div className="text-muted-foreground text-meta flex items-center gap-1.5">
              <span className="min-w-0 flex-1 truncate" title={pickLabel(pick)}>
                On {pickLabel(pick)}
              </span>
              <Button type="button" variant="ghost" size="icon-xs" aria-label="Cancel" onClick={() => setPick(null)}>
                {I.x}
              </Button>
            </div>
            <Textarea
              ref={box}
              value={text}
              placeholder="What should change here?"
              className="min-h-14"
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                  e.preventDefault()
                  send()
                } else if (e.key === 'Escape') {
                  e.stopPropagation()
                  setPick(null)
                }
              }}
            />
            <div className="flex justify-end gap-1.5">
              <Button type="button" variant="ghost" size="sm" onClick={() => comment(true)}>
                Pick again
              </Button>
              <Button type="submit" size="sm" disabled={!text.trim()}>
                Send to agent
              </Button>
            </div>
          </form>
        )}
      </div>
    </div>
  )
}

function originOf(ref: string): string | null {
  try {
    const u = new URL(ref)
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.origin : null
  } catch {
    return null
  }
}
