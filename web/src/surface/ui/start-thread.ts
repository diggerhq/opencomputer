import { EditorView } from '@codemirror/view'
import type { Surface } from '../store/surface-store'

/** What the box asks for when it starts a bot. */
export const BOT_PLACEHOLDER = 'What should it look after?'

// New thread is home with its box focused, also when home is already open (work 192).
// `now` draws home within the call, for a phone (phone/nav.ts). `bot`: the box starts a bot.
export function startThread(surface: Surface, now?: (change: () => void) => void, bot?: boolean) {
  const focus = () => focusDraft('new')
  if (now) {
    now(() => surface.openStart(bot))
    return focus()
  }
  surface.openStart(bot)
  requestAnimationFrame(focus)
}

/** Home with `text` in the box of a new thread, to edit and send. What is written there and not sent stays, with
 *  the text after it, unless it is one of `ours`, put there by an earlier press. */
export function startWith(surface: Surface, text: string, ours: readonly string[], now?: (change: () => void) => void) {
  const { startBot, drafts } = surface.get()
  surface.setScope(null, startBot && !!drafts.new?.trim())
  put(surface, 'new', text, ours)
  startThread(surface, now)
}

/** The same in the box of the open thread `sid`. On a phone the box is behind the side column, which closes. */
export function writeWith(surface: Surface, sid: string, text: string, now?: (change: () => void) => void) {
  put(surface, `t:${sid}`, text, [text])
  const focus = () => focusDraft(`t:${sid}`)
  if (!now) return requestAnimationFrame(focus)
  now(() => surface.closePane())
  focus()
}

function put(surface: Surface, key: string, text: string, ours: readonly string[]) {
  const was = surface.get().drafts[key] ?? ''
  surface.setDraft(key, !was.trim() || ours.includes(was) ? text : `${was.trimEnd()}\n\n${text}`)
}

/** What a new schedule starts from, in the box: it is said in words, never in a form. */
export const NEW_SCHEDULE = 'Set a schedule: '

/** Focus the box of the draft `key` with the editor's own caret: a plain `focus()` brings back the browser's old one. */
export function focusDraft(key: string) {
  const box = document.querySelector<HTMLElement>(`[data-draft="${key}"]`)
  if (box) EditorView.findFromDOM(box)?.focus()
}
