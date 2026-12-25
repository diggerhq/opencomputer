import { useRef, type MouseEvent, type ReactNode } from 'react'
import { ArrowUp } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { useS, useSurface } from '../hooks'
import { useIsPhone } from '../phone/context'
import { DraftChips } from './Attachments'
import { useFileDrop } from './file-drop'
import { I } from './icons'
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
const FRAME = 'bg-card focus-within:border-input flex flex-none flex-col rounded-xl border shadow-raised transition-[border-color,box-shadow] duration-150'
// A phone's button in it, pressed at a thumb's size.
const HIT = 'relative after:absolute after:-inset-1.5'
const keepFocus = (e: MouseEvent) => e.preventDefault()

export function Composer({
  draftKey,
  placeholder,
  onSend,
  autoFocus,
  rows = 1,
  className,
  tools,
  onElsewhere,
  above,
  noFiles,
  onStop,
}: {
  draftKey: string
  placeholder: string
  // Clears the draft too, as the surface's `start` and `send` do.
  onSend: (text: string, e: { meta: boolean }) => void
  autoFocus?: boolean
  rows?: number
  className?: string
  // Beside the send button, under the text: the settings pickers.
  tools?: ReactNode
  // The other way to send: not to this thread, to wherever it belongs.
  onElsewhere?: (text: string) => void
  // Over the text, in the same frame: a thread's tray.
  above?: ReactNode
  // What is written here carries no files: an answer to a question.
  noFiles?: boolean
  // While the agent works: on a phone Stop stands where Send does, until there is something to send.
  onStop?: () => void
}) {
  const surface = useSurface()
  const phone = useIsPhone()
  const text = useS((s) => s.drafts[draftKey] ?? '')
  const ids = useS((s) => s.draftAttachments[draftKey] ?? NONE)
  // Of the draft's files, how many the client still holds, and whether one failed.
  const held = useS((s) => s.attachments.filter((a) => ids.includes(a.id)).length)
  const failed = useS((s) => s.attachments.some((a) => a.state === 'failed' && ids.includes(a.id)))
  const canAttach = useS((s) => s.canAttach !== false) && !noFiles
  const fileInput = useRef<HTMLInputElement>(null)
  const meta = useRef(false)
  const ready = (!!text.trim() || held > 0) && !failed
  const stops = !!onStop && !ready && !failed && !text.trim()
  const send = () => {
    if (!ready) return
    onSend(text.trim(), { meta: meta.current })
    meta.current = false
  }
  const attach = (files: FileList | File[] | null | undefined) => {
    if (canAttach && files?.length) surface.attach(draftKey, [...files])
  }
  const drop = useFileDrop(canAttach, attach)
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
  const fileField = (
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
  )
  const paperclip = canAttach && (
    <>
      {fileField}
      <Tip label="Attach files">
        <Button variant="ghost" size="icon-sm" className="text-muted-foreground" aria-label="Attach files" onClick={() => fileInput.current?.click()}>
          {I.attach}
        </Button>
      </Tip>
    </>
  )
  const input = (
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
      // A phone has no Shift for a new line, and a Send under the thumb.
      returns={phone}
      className={phone ? 'order-2 min-w-0 flex-1 group-has-[.cm-focused]/box:order-1 group-has-[.cm-focused]/box:basis-full group-data-written/box:order-1 group-data-written/box:basis-full' : undefined}
    />
  )
  // On a phone, one line at rest: the paperclip, the text and Send. Written in, the text has the
  // width and the rest goes under it, as on the wide layout. The buttons do not take the focus, so
  // the keyboard and the box's shape stay as they are under the finger.
  if (phone)
    return (
      <div className={cn('group/box', FRAME, 'rounded-2xl p-1.5', className)} data-composer data-written={!!text || undefined}>
        {above}
        <DraftChips draftKey={draftKey} ids={ids} />
        {/* Between the buttons is the box too: a tap there writes. The text itself is what a keyboard goes to. */}
        {/* eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions */}
        <div
          className="flex flex-wrap items-center"
          onMouseDown={(e) => e.target === e.currentTarget && e.preventDefault()}
          onClick={(e) => e.target === e.currentTarget && e.currentTarget.querySelector<HTMLElement>('[data-draft]')?.focus()}
        >
          {canAttach && (
            <>
              {fileField}
              <Button
                variant="ghost"
                className={cn(HIT, 'text-muted-foreground order-1 size-9 group-has-[.cm-focused]/box:order-2 group-data-written/box:order-2')}
                aria-label="Attach files"
                onMouseDown={keepFocus}
                onClick={() => fileInput.current?.click()}
              >
                {I.attach}
              </Button>
            </>
          )}
          {input}
          <Button
            variant={ready ? 'default' : 'secondary'}
            className={cn(HIT, 'order-3 m-0.5 ml-auto size-8 rounded-full')}
            aria-label={stops ? 'Stop' : 'Send'}
            disabled={!ready && !stops}
            onMouseDown={keepFocus}
            onClick={() => {
              meta.current = false
              if (stops) onStop?.()
              else send()
            }}
          >
            {stops ? I.stop : <ArrowUp />}
          </Button>
        </div>
      </div>
    )
  return (
    <div
      className={cn(
        // Always a column: the paperclip's row is under the text.
        FRAME,
        'gap-1 p-1.5',
        drop.over && 'border-ring ring-ring/30 ring-3',
        className,
      )}
      data-composer
      data-dragging={drop.over || undefined}
      {...drop.handlers}
    >
      {above}
      {input}
      <DraftChips draftKey={draftKey} ids={ids} />
      <div className="flex items-center gap-1">
        {paperclip}
        <div className="min-w-0 flex-1">{tools}</div>
        {onElsewhere && (
          <Tip label={ids.length ? 'Files cannot go elsewhere yet' : 'Not for this thread: a model picks one, or starts one'}>
            <Button
              variant="ghost"
              size="sm"
              className="text-muted-foreground h-7 px-2 text-xs font-normal"
              disabled={!ready || ids.length > 0}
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
