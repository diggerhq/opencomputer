import { useSurface } from '../hooks'
import { linked, lookText } from '../store/passage'

// Work 194: a place in a thread that is pointed at, and what is done with it (Acts draws the buttons).

export interface Target {
  // The messages it is in, each with the words that name its part; no words when it is the whole message.
  parts: { at: number; q: string | null }[]
  // As markdown.
  text: string
}

export function usePoint(sid: string) {
  const surface = useSurface()
  const place = (t: Target) => ({ thread: sid, at: t.parts[0].at, q: t.parts[0].q })
  return {
    copy: (t: Target) => surface.copyLink(place(t)),
    look: (t: Target) => {
      const name = surface.store.getState().rows.session.get(sid)?.title || 'New thread'
      // The message it becomes is drawn at the end: said here when that is out of sight.
      const box = document.querySelector<HTMLElement>(`[data-highlight="${sid}"] [data-conversation]`)
      const away = !!box && box.scrollHeight - box.scrollTop - box.clientHeight > 80
      surface.elsewhere(sid, lookText(linked(name, surface.linkOf(place(t))), t.text))
      if (away) surface.toast({ text: t.parts[0].q ? 'Sent. The highlight says where it went' : 'Sent. Where it went is at the end of this thread' })
    },
  }
}

// How wide the bar is, to keep it on the screen: measured, on a mouse and on a phone.
export const barWidth = (canLink: boolean, coarse: boolean) => (coarse ? 182 : 174) - (canLink ? 0 : coarse ? 44 : 34)

// The surface they float on: paper lifted off paper by its shadow and a hair of ink, no drawn box.
export const FLOAT =
  'bg-popover text-popover-foreground rounded-[9px] shadow-[0_0_0_0.5px_rgb(20_19_17/0.14),0_1px_2px_rgb(20_19_17/0.05),0_8px_24px_-6px_rgb(20_19_17/0.16)] dark:shadow-[0_0_0_0.5px_rgb(255_255_255/0.16),0_8px_24px_-6px_rgb(0_0_0/0.6)]'
