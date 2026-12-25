import { useMemo, useRef, useState, type ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { useS, useSurface } from '../hooks'
import { DraftChips } from './Attachments'
import { useFileDrop } from './file-drop'
import { I } from './icons'
import { threadRef } from './links'
import { Mk } from './Mark'
import { threadView } from '../store/views'
import { MarkdownInput } from './MarkdownInput'
import { Tip } from './Tip'

// ---- the composer: the dashboard's chat box, whose draft is kept (R44) ----
//
// Files come in by the paperclip, by drop, or by paste (work 126); they show
// as chips under the text and upload at once. The message can be sent while
// they upload: it waits for them. A failed chip must be taken out first.
// On a deployment with no store for files (`canAttach` false) there is no
// paperclip, and a dropped or pasted file is ignored.

const NONE: string[] = []

export function Composer({
  draftKey,
  placeholder,
  onSend,
  autoFocus,
  rows = 1,
  className,
  tools,
  onElsewhere,
}: {
  draftKey: string
  placeholder: string
  onSend: (text: string, e: { meta: boolean }) => void
  autoFocus?: boolean
  rows?: number
  className?: string
  // Beside the send button, under the text: the settings pickers.
  tools?: ReactNode
  // The other way to send: not to this thread, to wherever it belongs.
  onElsewhere?: (text: string) => void
}) {
  const surface = useSurface()
  const text = useS((s) => s.drafts[draftKey] ?? '')
  const ids = useS((s) => s.draftAttachments[draftKey] ?? NONE)
  // Of the draft's files, how many the client still holds, and whether one failed.
  const held = useS((s) => s.attachments.filter((a) => ids.includes(a.id)).length)
  const failed = useS((s) => s.attachments.some((a) => a.state === 'failed' && ids.includes(a.id)))
  const canAttach = useS((s) => s.canAttach !== false)
  const fileInput = useRef<HTMLInputElement>(null)
  const meta = useRef(false)
  const ready = (!!text.trim() || held > 0) && !failed
  const send = () => {
    if (!ready) return
    surface.setDraft(draftKey, '')
    onSend(text.trim(), { meta: meta.current })
    meta.current = false
  }
  const attach = (files: FileList | File[] | null | undefined) => {
    if (canAttach && files?.length) surface.attach(draftKey, [...files])
  }
  const drop = useFileDrop(canAttach, attach)
  // PROTOTYPE (work 194): `[[` at the end of the text finds a thread by its title; Enter puts its link in.
  // (The real one follows the caret and uses the finder of work 193.)
  const typed = /\[\[([^[\]\n]*)\]{0,2}$/.exec(text)
  const [shut, setShut] = useState<string | null>(null)
  const [pick, setPick] = useState(0)
  const all = useS((s) => s.rows)
  const me = useS((s) => s.me)
  const found = useMemo(() => {
    if (!typed) return []
    const q = typed[1].trim().toLowerCase()
    const here = draftKey.startsWith('t:') ? draftKey.slice(2) : null
    return [...all.session.values()]
      .filter((t) => t.id !== here && t.title && t.title.toLowerCase().includes(q))
      .sort((a, b) => (b.lastActiveAt ?? '').localeCompare(a.lastActiveAt ?? ''))
      .slice(0, 6)
      .map((t) => threadView(all, me, t.id))
      .filter((t) => !!t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [typed?.[1], all, me, draftKey])
  const finding = !!typed && shut !== text && found.length > 0
  const at = Math.min(pick, found.length - 1)
  const put = (id: string) => {
    const t = all.session.get(id)
    const url = surface.linkOf({ thread: id })
    if (!typed || !t || !url) return
    const next = `${text.slice(0, typed.index)}[${(t.title ?? '').replace(/[[\]]/g, '')}](${url}) `
    surface.setDraft(draftKey, next)
    setPick(0)
    // After the box has drawn it: the caret goes to the end.
    setTimeout(() => {
      const box = document.querySelector<HTMLElement>(`[data-draft="${draftKey}"]`)
      if (!box) return
      box.focus()
      const r = document.createRange()
      r.selectNodeContents(box)
      r.collapse(false)
      getSelection()?.removeAllRanges()
      getSelection()?.addRange(r)
    }, 30)
  }
  const button = (
    // Filled once there is something to send: text, or a file that uploaded.
    <Button
      size="icon-sm"
      variant={ready ? 'default' : 'secondary'}
      className="rounded-full"
      aria-label="Send"
      title={failed ? 'Remove the failed file to send' : 'Send (Enter)'}
      disabled={!ready}
      onClick={() => {
        meta.current = false
        send()
      }}
    >
      {I.up}
    </Button>
  )
  return (
    <div
      className={cn(
        // Always a column: the paperclip's row is under the text.
        'bg-card focus-within:border-input relative flex flex-none flex-col gap-1 rounded-xl border p-1.5 shadow-raised transition-[border-color,box-shadow] duration-150',
        drop.over && 'border-ring ring-ring/30 ring-3',
        className,
      )}
      data-dragging={drop.over || undefined}
      {...drop.handlers}
      // Before the box's own keys: with the list open, Enter picks and does not send.
      onKeyDownCapture={(e) => {
        if (!finding) return
        const k = e.key
        if (k !== 'ArrowDown' && k !== 'ArrowUp' && k !== 'Enter' && k !== 'Tab' && k !== 'Escape') return
        e.preventDefault()
        e.stopPropagation()
        if (k === 'ArrowDown') setPick((at + 1) % found.length)
        else if (k === 'ArrowUp') setPick((at + found.length - 1) % found.length)
        else if (k === 'Escape') setShut(text)
        else put(found[at].id)
      }}
    >
      {finding && (
        <div
          role="listbox"
          aria-label="Link a thread"
          data-thread-finder
          className="bg-popover text-popover-foreground absolute bottom-full left-0 z-20 mb-1.5 w-80 max-w-full rounded-lg border p-1 shadow-md"
          onMouseDown={(e) => e.preventDefault()}
        >
          {found.map((t, i) => (
            <button
              key={t.id}
              type="button"
              role="option"
              aria-selected={i === at}
              className="aria-selected:bg-accent flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-sm outline-none max-[700px]:h-10"
              onMouseEnter={() => setPick(i)}
              onClick={() => put(t.id)}
            >
              <Mk mark={t.mark} small />
              <span className="min-w-0 flex-1 truncate">{t.title}</span>
            </button>
          ))}
        </div>
      )}
      <MarkdownInput
        draftKey={draftKey}
        placeholder={placeholder}
        rows={rows}
        focus={autoFocus}
        value={text}
        onChange={(t) => surface.setDraft(draftKey, t)}
        // Only the Enter that sends says whether ⌘ was held: a ⌘V before a
        // click on Send must not interrupt the agent (work 134).
        onSend={(e) => {
          meta.current = e.meta
          send()
        }}
        onFiles={canAttach ? attach : undefined}
        linkName={(url) => all.session.get(threadRef(url)?.id ?? '')?.title ?? null}
      />
      <DraftChips draftKey={draftKey} ids={ids} />
      <div className="flex items-center gap-1">
        {canAttach && (
          <>
            <input
              ref={fileInput}
              type="file"
              multiple
              className="hidden"
              aria-hidden
              tabIndex={-1}
              onChange={(e) => {
                attach(e.target.files)
                e.target.value = ''
              }}
            />
            <Tip label="Attach files">
              <Button variant="ghost" size="icon-sm" className="text-muted-foreground" aria-label="Attach files" onClick={() => fileInput.current?.click()}>
                {I.attach}
              </Button>
            </Tip>
          </>
        )}
        <div className="min-w-0 flex-1">{tools}</div>
        {onElsewhere && (
          <Tip label="Not for this thread: it goes where it belongs">
            <Button
              variant="ghost"
              size="sm"
              className="text-muted-foreground h-7 px-2 text-xs font-normal"
              disabled={!ready}
              onClick={() => {
                surface.setDraft(draftKey, '')
                onElsewhere(text.trim())
              }}
            >
              Elsewhere
            </Button>
          </Tip>
        )}
        {button}
      </div>
    </div>
  )
}
