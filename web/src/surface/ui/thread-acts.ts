import type { Surface } from '../store/surface-store'
import type { ThreadView } from '../store/views'

// What a thread's rows and panes do on the person's click or reply.

// A thread in a track opens its details in the track's side pane (work 155).
// On a phone, where the pane is a sheet, it opens on its own.
export function openFromTrack(surface: Surface, sid: string) {
  if (narrow()) surface.openThread(sid)
  else surface.openDetails(sid)
}

// A phone's window: the list covers the pane, and side panes are sheets.
export const narrow = () => window.matchMedia('(max-width: 700px)').matches

// A typed reply to a single open question is its answer (T3); one with
// files is a message, since an answer carries none.
export function replyTo(surface: Surface, thread: ThreadView) {
  const sid = thread.id
  return (text: string, e: { meta: boolean }) => {
    const ask = thread.ask
    const qs =
      ask?.kind === 'question'
        ? ((ask.question?.questions ?? []) as { id?: string }[])
        : []
    const files = surface.get().draftAttachments[`t:${sid}`]?.length
    if (ask && qs.length === 1 && !files)
      surface.answer(sid, ask.id, {
        answers: [{ questionId: qs[0].id ?? '0', choices: [], text }],
      })
    else surface.send(sid, text, { now: e.meta, draftKey: `t:${sid}` })
  }
}
