// Following the end of a conversation as it grows, until the reader leaves it.

// The pane's position: how far down it is, and how tall its view is.
export type Seen = { top: number; bottom: number; view: number }

export const at = (el: HTMLElement): Seen => ({
  top: el.scrollTop,
  bottom: el.scrollHeight - el.scrollTop - el.clientHeight,
  view: el.clientHeight,
})

// Whether the pane keeps following the end, from where it was to where it is.
// Any move up by the reader leaves the end, however small: a trackpad moves a
// few pixels at a time, and a distance from the end would snap each one back
// on the next render. Content growing below does not move the top, content
// shrinking clamps it at the end, and a resizing view is not the reader.
// Moving down to near the end, or reaching it, follows it again.
export function following(was: boolean, from: Seen, to: Seen): boolean {
  if (to.view === from.view && to.top < from.top && to.bottom > 1) return false
  if (to.bottom <= 1 || (to.top > from.top && to.bottom < 24)) return true
  return was
}

/** How much of the view a message may take before its reply starts: a longer one shows its end. */
const MESSAGE = 0.4

// The still page: a message the person sends goes to the top of the view, and
// the reply is written into the empty space below it. This is how tall the rows
// must be, at least, for the end to be there: from the message, one view. While
// the reply is shorter the end does not move, so following it moves nothing.
export function stillHeight(message: { start: number; size: number }, view: number): number {
  return message.start + Math.max(0, message.size - view * MESSAGE) + view
}
