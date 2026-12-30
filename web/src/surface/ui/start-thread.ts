import { EditorView } from '@codemirror/view'
import type { Surface } from '../store/surface-store'

/** What the box asks for when it starts a bot. */
export const BOT_PLACEHOLDER = 'What should it look after?'
/** Of a box that writes to a bot or a thing by name: home's when one is chosen, and a bot's own page. */
export const tellPlaceholder = (name: string) => `Tell ${name || 'it'}…`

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
 *  the text after it, unless it is one of `ours`, put there by an earlier press. A bot chosen for what the person
 *  wrote stays chosen with it; text they did not write starts a thread. */
export function startWith(surface: Surface, text: string, ours: readonly string[], now?: (change: () => void) => void) {
  const { startBot, drafts } = surface.get()
  surface.setScope(null, startBot && !gives(drafts.new, ours))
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

/** Whether the draft `was` gives way to a text put in its place. */
const gives = (was = '', ours: readonly string[]) => !was.trim() || ours.includes(was)

function put(surface: Surface, key: string, text: string, ours: readonly string[]) {
  const was = surface.get().drafts[key] ?? ''
  surface.setDraft(key, gives(was, ours) ? text : `${was.trimEnd()}\n\n${text}`)
}

/** What a bot is, wherever there is none yet: by the word Bots in the list, and on their page. */
export const A_BOT = 'A bot looks after something for you.'

/** What a new schedule starts from, in the box: it is said in words, never in a form. */
export const NEW_SCHEDULE = 'Set a schedule: '

/** Focus the box of the draft `key` with the editor's own caret: a plain `focus()` brings back the browser's old one. */
export function focusDraft(key: string) {
  const box = document.querySelector<HTMLElement>(`[data-draft="${key}"]`)
  if (box) EditorView.findFromDOM(box)?.focus()
}
