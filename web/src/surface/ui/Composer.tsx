import type { ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { useS, useSurface } from '../hooks'
import { useIsPhone } from '../phone/context'
import { AudioLines } from 'lucide-react'
import { useState } from 'react'
import { DictateButton } from '../voice/Dictate'
import { voiceEnabled } from '../voice/live'
import { PhoneSend } from '../phone/PhoneSend'
import { AttachButton, DraftChips } from './Attachments'
import { useFileDrop } from './file-drop'
import { I } from './icons'
import { threadRef } from '../store/passage'
import { MarkdownInput } from './MarkdownInput'
import { keepFocus } from './press'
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
  onUp,
  onCall,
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
  // ↑ in an empty box: true when it took a waiting message back to edit.
  onUp?: () => boolean
  // A voice call (design 035): in an empty box, Call stands where Send does.
  onCall?: () => void
}) {
  const surface = useSurface()
  const phone = useIsPhone()
  const text = useS((s) => s.drafts[draftKey] ?? '')
  const ids = useS((s) => s.draftAttachments[draftKey] ?? NONE)
  // Of the draft's files, how many the client still holds, and whether one failed.
  const held = useS((s) => s.attachments.filter((a) => ids.includes(a.id)).length)
  const failed = useS((s) => s.attachments.some((a) => a.state === 'failed' && ids.includes(a.id)))
  const canAttach = useS((s) => s.canAttach !== false) && !noFiles
  // Dictation (design 035), where calls are on in this browser.
  const [dictates] = useState(voiceEnabled)
  const ready = (!!text.trim() || held > 0) && !failed
  const stops = !!onStop && !ready && !failed && !text.trim()
  // `meta`: sent with ⌘ held, which does not wait for the agent's next step (work 134).
  const send = (meta = false) => {
    if (ready) onSend(text.trim(), { meta })
  }
  const attach = (files: FileList | File[] | null | undefined) => {
    if (canAttach && files?.length) surface.attach(draftKey, [...files])
  }
  const drop = useFileDrop(canAttach, attach)
  const goElsewhere = () => {
    surface.setDraft(draftKey, '')
    onElsewhere?.(text.trim())
  }
  const button = onCall && !ready && !failed && !text.trim() ? (
    <Button size="icon-sm" variant="default" shape="pill" aria-label="Call" title="Talk to this thread" onClick={onCall}>
      <AudioLines />
    </Button>
  ) : (
    // Filled once there is something to send: text, or a file that uploaded.
    <Button
      size="icon-sm"
      variant={ready ? 'default' : 'secondary'}
      shape="pill"
      aria-label="Send"
      title={failed ? 'Remove the failed file to send' : 'Send (Enter)'}
      disabled={!ready}
      onClick={() => send()}
    >
      {I.up}
    </Button>
  )
  const input = (
    <MarkdownInput
      draftKey={draftKey}
      placeholder={placeholder}
      rows={rows}
      focus={autoFocus}
      value={text}
      onChange={(t) => surface.setDraft(draftKey, t)}
      onSend={(e) => send(e.meta)}
      onFiles={canAttach ? attach : undefined}
      linkName={(url) => surface.get().rows.session.get(threadRef(url)?.id ?? '')?.title ?? null}
      // A phone has no Shift for a new line, and a Send under the thumb.
      returns={phone}
      className={phone ? 'order-2 min-w-0 flex-1 writing:order-1 writing:basis-full' : undefined}
    />
  )
  // On a phone, one line at rest: the paperclip, the text and Send. Written in, the text has the width and the
  // rest goes under it, as on the wide layout, with what the message is sent with between the two. The buttons
  // do not take the focus, so the keyboard and the box's shape stay as they are under the finger.
  if (phone)
    return (
      <div className={cn(FRAME, 'relative min-h-0 flex-initial rounded-2xl p-1.5', className)} data-composer data-written={!!text || undefined}>
        {above}
        <DraftChips draftKey={draftKey} ids={ids} />
        {/* Between the buttons is the box too: a tap there writes. The text itself is what a keyboard goes to. */}
        {/* eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions */}
        <div
          className="relative flex flex-none flex-wrap items-center"
          onMouseDown={(e) => e.target === e.currentTarget && e.preventDefault()}
          onClick={(e) => e.target === e.currentTarget && e.currentTarget.querySelector<HTMLElement>('[data-draft]')?.focus()}
        >
          {canAttach && (
            <AttachButton onFiles={attach} icon={I.plus} className="relative order-1 size-9 after:absolute after:-inset-1.5 writing:order-2" onMouseDown={keepFocus} />
          )}
          {input}
          {/* Room left for what follows on its row: the other ways, Send, and the mic when there is one. */}
          {tools && <div className={cn('order-2 hidden min-w-0 writing:flex', dictates ? 'max-w-[calc(100%-10rem)]' : 'max-w-[calc(100%-7.5rem)]')}>{tools}</div>}
          {/* The mic, then Call in an empty box or Send, as on the wide layout. */}
          {dictates && <DictateButton draftKey={draftKey} big className="relative order-3 m-0.5 ml-auto" />}
          {onCall && !stops && !ready && !failed && !text.trim() ? (
            <Button
              size="icon"
              variant="default"
              shape="pill"
              className={cn('relative order-3 m-0.5 flex-none after:absolute after:-inset-1.5', dictates ? 'ml-0.5' : 'ml-auto')}
              aria-label="Call"
              onMouseDown={keepFocus}
              onClick={onCall}
            >
              <AudioLines />
            </Button>
          ) : (
            <PhoneSend
              ready={ready}
              stops={stops}
              onSend={send}
              onStop={onStop}
              onElsewhere={onElsewhere && !ids.length ? goElsewhere : undefined}
              beside={dictates}
            />
          )}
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
      onKeyDownCapture={(e) => {
        if (!onUp || e.key !== 'ArrowUp' || e.shiftKey || e.altKey || e.metaKey || e.ctrlKey || e.nativeEvent.isComposing) return
        if (text.trim() || ids.length) return
        if (onUp()) e.preventDefault()
      }}
    >
      {above}
      {input}
      <DraftChips draftKey={draftKey} ids={ids} />
      <div className="flex items-center gap-1">
        {canAttach && <AttachButton onFiles={attach} />}
        <div className="min-w-0 flex-1">{tools}</div>
        {onElsewhere && (
          <Tip label={ids.length ? 'Files cannot go elsewhere yet' : 'Not for this thread: a model picks one, or starts one'}>
            <Button
              variant="ghost"
              size="xs"
              disabled={!ready || ids.length > 0}
              onClick={goElsewhere}
            >
              Elsewhere
            </Button>
          </Tip>
        )}
        {/* Dictation sits beside Send, as Call does in an empty box. */}
        {dictates && <DictateButton draftKey={draftKey} />}
        {button}
      </div>
    </div>
  )
}
