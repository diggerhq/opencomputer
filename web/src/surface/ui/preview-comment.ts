// What the comment script in a framed preview (managed-agents
// src/previews/annotate.ts) sends when the person picks an element or an area,
// and the message that goes to the agent from it: enough to find the place in
// the code and to see it again (URL, viewport, selector, text, box).

export type PickBox = { x: number; y: number; width: number; height: number }
export type PickedElement = { selector: string; tag: string; text: string; html: string; rect: PickBox }
export type Pick = {
  url: string
  title?: string
  viewport: { width: number; height: number; scrollX: number; scrollY: number; dpr?: number }
} & (({ kind: 'element' } & PickedElement) | { kind: 'area'; rect: PickBox; text: string; elements: PickedElement[] })

/** A message from the frame, if it is one of the script's: `{ oc: … }`. */
export type FrameMessage =
  | { oc: 'ready' | 'moved'; url: string; title?: string }
  | { oc: 'picked'; pick: Pick }
  | { oc: 'off' }

export function frameMessage(data: unknown): FrameMessage | null {
  if (!data || typeof data !== 'object') return null
  const d = data as Record<string, unknown>
  if ((d.oc === 'ready' || d.oc === 'moved') && typeof d.url === 'string') return d as FrameMessage
  if (d.oc === 'off') return { oc: 'off' }
  if (d.oc === 'picked' && isPick(d.pick)) return { oc: 'picked', pick: d.pick }
  return null
}

function isPick(p: unknown): p is Pick {
  if (!p || typeof p !== 'object') return false
  const o = p as Record<string, unknown>
  return (o.kind === 'element' || o.kind === 'area') && typeof o.url === 'string' && !!o.viewport && !!o.rect
}

const box = (r: PickBox) => `x ${r.x}, y ${r.y}, ${r.width}×${r.height}`
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)
const quoted = (s: string) => (s ? ` "${clip(s, 120)}"` : '')

/** One line naming what was picked, for the comment box. */
export function pickLabel(p: Pick): string {
  if (p.kind === 'element') return `${p.tag}${quoted(p.text)}`
  return `Area ${p.rect.width}×${p.rect.height}${quoted(p.text)}`
}

/** The message to the agent. */
export function commentMessage(p: Pick, comment: string): string {
  const v = p.viewport
  const where = `${p.url} (viewport ${v.width}×${v.height}${v.scrollY || v.scrollX ? `, scrolled to ${v.scrollX},${v.scrollY}` : ''})`
  const lines = [comment.trim(), '', `Comment on the preview, at ${where}:`]
  if (p.kind === 'element') {
    lines.push(`- Element \`${p.selector}\`${quoted(p.text)}, at ${box(p.rect)}`)
    if (p.html) lines.push('', '```html', clip(p.html, 400), '```')
  } else {
    lines.push(`- Area at ${box(p.rect)}${p.elements.length ? ', containing:' : ''}`)
    for (const e of p.elements) lines.push(`  - \`${e.selector}\`${quoted(e.text)}`)
  }
  return lines.join('\n')
}
