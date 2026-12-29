// A thread's summary as the agent writes it, read into what the tray draws. The subset is the server's
// (services/managed-agents/src/actors/org/mutations/summary-text.ts), which refuses anything else:
// paragraphs, one level of bullets, labels over bullets; bold, code and links in the text.
//
// The agent never says how it is laid out. Bullets that all open with a bold name become rows in
// columns; a name that is a link shows the live state of what it leads to; labels put their bullets
// beside them. Text from an older or newer server that fits none of this is drawn as paragraphs.

/** A bullet; `name` and `href` when it opens with a bold phrase, itself perhaps a link. */
export type Row = { name: string | null; href: string | null; text: string }
export type Block =
  | { kind: 'text'; text: string }
  | { kind: 'bullets'; items: string[] }
  | { kind: 'rows'; rows: Row[]; linked: boolean }
  | { kind: 'groups'; groups: { label: string; items: string[] }[] }

const BULLET = /^\s*[-*]\s+(.*)$/
const LABEL = /^\s*#{1,6}\s+(.*)$/
const NAMED = /^(?:\[\*\*(.+?)\*\*\]\(([^)\s]+)\)|\*\*\[([^\]]+)\]\(([^)\s]+)\)\*\*|\*\*(.+?)\*\*)\s*(.*)$/

function row(item: string): Row {
  const m = NAMED.exec(item)
  if (!m) return { name: null, href: null, text: item }
  // "**Name**: text" and "**Name** - text" are the same row as "**Name** text".
  return { name: (m[1] ?? m[3] ?? m[5]).replace(/:$/, ''), href: m[2] ?? m[4] ?? null, text: m[6].replace(/^(?::|[-–—](?=\s))\s*/, '') }
}

function bullets(items: string[]): Block {
  const rows = items.map(row)
  return rows.every((r) => r.name) ? { kind: 'rows', rows, linked: rows.some((r) => r.href) } : { kind: 'bullets', items }
}

export function parseSummary(source: string): Block[] {
  const out: Block[] = []
  let text: string[] = []
  let items: string[] = []
  // The label its bullets go under, until a paragraph follows them.
  let group: { label: string; items: string[] } | null = null
  const endText = () => {
    if (text.length) out.push({ kind: 'text', text: text.join(' ') })
    text = []
  }
  const endItems = () => {
    if (items.length) out.push(bullets(items))
    items = []
  }
  // Whether the line before was blank: one right under a bullet goes on with it.
  let blank = true
  for (const line of source.trim().split(/\r?\n/)) {
    const label = LABEL.exec(line)
    const bullet = BULLET.exec(line)
    if (!line.trim()) {
      endText()
    } else if (label) {
      endText()
      endItems()
      group = { label: label[1].trim(), items: [] }
      const last = out[out.length - 1]
      if (last?.kind === 'groups') last.groups.push(group)
      else out.push({ kind: 'groups', groups: [group] })
    } else if (bullet) {
      endText()
      ;(group?.items ?? items).push(bullet[1].trim())
    } else {
      const under = group ? group.items : items
      if (group && !under.length) under.push(line.trim())
      else if (!blank && under.length && !text.length) under[under.length - 1] += ` ${line.trim()}`
      else {
        endItems()
        group = null
        text.push(line.trim())
      }
    }
    blank = !line.trim()
  }
  endText()
  endItems()
  return out
}

export type Span =
  | { kind: 'text'; text: string }
  | { kind: 'code'; text: string }
  | { kind: 'bold'; spans: Span[] }
  | { kind: 'link'; href: string; spans: Span[] }

const INLINE = /`([^`]+)`|\*\*(.+?)\*\*|\[([^\]]+)\]\(([^)\s]+)\)/

export function inline(text: string): Span[] {
  const out: Span[] = []
  let rest = text
  for (let m = INLINE.exec(rest); m; m = INLINE.exec(rest)) {
    if (m.index) out.push({ kind: 'text', text: rest.slice(0, m.index) })
    if (m[1] !== undefined) out.push({ kind: 'code', text: m[1] })
    else if (m[2] !== undefined) out.push({ kind: 'bold', spans: inline(m[2]) })
    else out.push({ kind: 'link', href: m[4], spans: inline(m[3]) })
    rest = rest.slice(m.index + m[0].length)
  }
  if (rest) out.push({ kind: 'text', text: rest })
  return out
}

/** The text as it is read, without its marks: for a line too narrow to draw them in. */
export const plain = (text: string): string =>
  inline(text)
    .map(function read(s): string {
      return 'text' in s ? s.text : s.spans.map(read).join('')
    })
    .join('')

/** What a link names: a thread, a result, or an address. An id is enough; so is any address that holds it. */
export function linked(href: string): { thread: string } | { result: string } | { url: string } | null {
  const result = /(?:^|[/=])(res_[a-z0-9]+)\b/i.exec(href)
  if (result) return { result: result[1] }
  const thread = /(?:^|\/)(cs_[a-z0-9]+)\b/i.exec(href)
  if (thread) return { thread: thread[1] }
  return /^https?:\/\//i.test(href) ? { url: href } : null
}
