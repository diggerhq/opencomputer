import { derive } from '@opencomputer/sdk/computer'
import type { Surface } from '../store/surface-store'
import { isUnfinished, whyNot } from '../store/bot-calls'
import { whenInWords } from '../store/schedule-words'
import { ixOf, nameOf, pinsOf, schedulesOf, type ThreadView } from '../store/views'
import type { Ask } from './use-confirm'

// What a thread's rows and panes do on the person's click or reply.

// A typed reply answers the question on screen above the box, `needId`, and no other (design 026 5.2);
// else, to a single open question of a tool, it is its answer (T3). One with files is a message, since an
// answer carries none.
// `answerNeed`: how it goes, when not at once (a phone waits, for its Undo).
export function replyTo(
  surface: Surface,
  thread: ThreadView,
  needId: string | null,
  answerNeed: (needId: string, text: string) => void = (id, text) => surface.answerNeed(id, { text }),
) {
  const sid = thread.id
  const draftKey = `t:${sid}`
  return (text: string, e: { meta: boolean }) => {
    const files = surface.get().draftAttachments[draftKey]?.length
    if (needId && !files) {
      answerNeed(needId, text)
      surface.setDraft(draftKey, '')
      return
    }
    const ask = thread.ask
    const qs =
      ask?.kind === 'question'
        ? ((ask.question?.questions ?? []) as { id?: string }[])
        : []
    if (ask && qs.length === 1 && !files) {
      surface.answer(sid, ask.id, {
        answers: [{ questionId: qs[0].id ?? '0', choices: [], text }],
      })
      surface.setDraft(draftKey, '')
    } else surface.send(sid, text, { now: e.meta, draftKey })
  }
}

const listed = (titles: string[]) =>
  titles.length <= 3
    ? titles.join(', ')
    : `${titles.slice(0, 3).join(', ')} and ${titles.length - 3} more`

/** A published bot is one for life (design 031 7): Done closes it for good, and it is neither deleted nor made a thread again. */
export const forLife = (t: ThreadView): boolean => t.session.published === true

const closeAsk = (surface: Surface, t: ThreadView): Ask => ({
  title: `Close ${t.title} for good?`,
  description: 'Nobody can talk to it any more, and it can’t be opened again. Everyone keeps their chats to read.',
  confirmLabel: 'Close it',
  destructive: true,
  onConfirm: () => surface.done(t.id, { final: true }),
})

/** Whether publishing it has not finished. */
export const unfinished = (surface: Surface, t: ThreadView): boolean => isUnfinished(surface.get().bots[t.id])

/** What Done is called on it. */
export const doneLabel = (surface: Surface, t: ThreadView): string => (unfinished(surface, t) ? 'Remove' : forLife(t) ? 'Close for good' : 'Mark done')

const removeAsk = (surface: Surface, t: ThreadView): Ask => ({
  title: `Remove ${t.title}?`,
  description: 'It was never published, and nobody has talked to it. Your private bot stays as it is.',
  confirmLabel: 'Remove it',
  destructive: true,
  onConfirm: () => {
    const from = surface.get().bots[t.id]?.publishedFrom
    void surface.removeUnfinished(t.id).then(
      () => {
        if (from && surface.get().loc.thread === t.id) surface.openThread(from)
      },
      (e) => surface.toast({ text: `${t.title} was not removed: ${whyNot(e)}`, tone: 'error' }),
    )
  },
})

// Done, said first when it closes more than this thread (design 026 5.4), ends a schedule (027 5.6), or
// it waits on the person. Returns the question to ask, or null when it can be done at once.
export function doneAsk(surface: Surface, thread: ThreadView): Ask | null {
  const rows = surface.get().rows
  const ix = ixOf(rows)
  const closed = derive.closedByDone(ix, thread.id).threads
  // A bot's conversations end with it, and are no threads of the list: neither counted nor named, others' least of all.
  const under = closed.filter((t) => !derive.isConversation(ix, t.id))
  const ending = [thread.id, ...closed.map((t) => t.id)].flatMap((sid) => schedulesOf(rows, sid)).map((s) => `“${whenInWords(s.when)}”`)
  const ends = ending.length ? `This ends the ${ending.length === 1 ? 'schedule' : 'schedules'} ${listed(ending)}.` : ''
  const done = () => surface.done(thread.id)
  if (under.length)
    return {
      title: `Mark "${thread.title}" done, with ${under.length} under it?`,
      description: `${listed(under.map((t) => nameOf(rows.session.get(t.id))))} ${under.length === 1 ? 'is' : 'are'} closed with it. ${ends && `${ends} `}Anything still working stops. Undo opens them again.`,
      confirmLabel: 'Mark all done',
      onConfirm: done,
    }
  if (ending.length)
    return {
      title: `Mark "${thread.title}" done?`,
      description: `${ends} Undo brings ${ending.length === 1 ? 'it' : 'them'} back.`,
      confirmLabel: 'Mark done',
      onConfirm: done,
    }
  if (thread.mark === 'needs')
    return {
      title: `"${thread.title}" is waiting on you`,
      description: 'Mark it done anyway?',
      confirmLabel: 'Mark done',
      onConfirm: done,
    }
  return null
}

/**
 * Whether the person may make it a bot, or make it one no longer: their own open thread, at the top (design 028 2).
 * Not one that runs on a Slack thread: people write to a bot in their own conversations with it, and that thread's are Slack's.
 */
export const mayBeBot = (surface: Surface, t: ThreadView): boolean =>
  !forLife(t) && !t.done && !t.parent && !t.standIn && t.session.owner.id === surface.get().me && (t.bot || !t.session.origin.slack)

/** The switch, both ways. */
export const botItem = (surface: Surface, t: ThreadView) => ({
  label: t.bot ? 'Stop being a bot' : 'Make this a bot',
  onSelect: () => surface.setBot(t.id, !t.bot),
})

// Done, asked first where it must be. On a proposed Done this accepts it, as ⌘E does.
export function markDone(surface: Surface, thread: ThreadView, confirm: (a: Ask) => void) {
  if (forLife(thread)) return confirm(unfinished(surface, thread) ? removeAsk(surface, thread) : closeAsk(surface, thread))
  const proposed = thread.proposals.find((p) => p.type === 'done')
  if (proposed) return surface.accept(proposed.id)
  const ask = doneAsk(surface, thread)
  if (ask) confirm(ask)
  else surface.done(thread.id)
}

// Delete: with threads under it, the person chooses whether they go too or move to the top. A bot's conversations
// go with it either way, are not counted among them, and never move to the list.
export function deleteAsk(surface: Surface, thread: ThreadView): Ask {
  const ix = ixOf(surface.get().rows)
  const kids = derive.descendantsOf(ix, thread.id).filter((t) => !derive.isConversation(ix, t.id)).length
  // What each person said to a bot, and it to them, goes with the bot.
  const gone = thread.bot ? " Everyone's messages with it go too." : ''
  if (!kids)
    return {
      title: `Delete "${thread.title}"?`,
      description: `This cannot be undone.${gone}`,
      confirmLabel: 'Delete',
      destructive: true,
      onConfirm: () => surface.deleteThread(thread.id),
    }
  const n = kids === 1 ? 'the thread under it' : `the ${kids} threads under it`
  return {
    title: `Delete "${thread.title}"?`,
    description: `This cannot be undone. Delete only this, and ${n} ${kids === 1 ? 'moves' : 'move'} to the top of the list; or delete ${kids === 1 ? 'it' : 'them'} too.${gone}`,
    confirmLabel: kids === 1 ? 'Delete both' : 'Delete all',
    destructive: true,
    onConfirm: () => surface.deleteThread(thread.id, 'delete'),
    alt: { label: 'Delete only this', onConfirm: () => surface.deleteThread(thread.id, 'keep') },
  }
}

// A top-level thread is pinned (Pinned, between Bots and Threads, which keeps it there too); one under
// another can only be kept in the list. Neither for a bot or a Done thread.
export const mayPin = (t: ThreadView) => t.depth === 1 && !t.bot && !t.done
export function keepItem(surface: Surface, t: ThreadView): { label: string; onSelect: () => void } | null {
  if (t.done || t.bot) return null
  if (mayPin(t)) {
    const on = pinsOf(surface.get().rows, surface.get().me).includes(t.id)
    return { label: on ? 'Unpin' : 'Pin', onSelect: () => surface.pin(t.id, !on) }
  }
  return { label: t.keep ? 'Stop keeping' : 'Keep in list', onSelect: () => surface.keep(t.id, !t.keep) }
}
