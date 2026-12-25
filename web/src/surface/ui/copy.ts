import type { ClipboardEvent } from 'react'

// What a selection in the conversation leaves on the clipboard: its words and
// their structure, not the screen's. Plain text is markdown, as it was written,
// so a list keeps its numbers and a table its columns; rich text is bare HTML,
// without this page's fonts and colours. A selection inside one paragraph, cell
// or code block is only its text.

// The screen's own furniture: buttons, icons, clocks, day lines.
const SKIP = 'button, [role=button], svg, [aria-hidden=true], .sr-only, [data-nocopy]'
const KEEP = new Set(['P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'UL', 'OL', 'LI', 'PRE', 'CODE', 'BLOCKQUOTE', 'TABLE', 'THEAD', 'TBODY', 'TR', 'TH', 'TD', 'A', 'STRONG', 'EM', 'DEL', 'BR', 'HR', 'IMG', 'DIV'])
const BLOCK = new Set(['P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'UL', 'OL', 'PRE', 'BLOCKQUOTE', 'TABLE', 'HR', 'DIV'])
const LISTS = new Set(['UL', 'OL'])

const isEl = (n: Node): n is HTMLElement => n.nodeType === 1
const isBlock = (n: Node) => isEl(n) && BLOCK.has(n.tagName)

// ---- the selected part of the page, as bare elements ----

function prune(n: Node, range: Range, pre = false): Node[] {
  if (!range.intersectsNode(n)) return []
  if (n.nodeType === 3) {
    const text = n.nodeValue ?? ''
    const from = n === range.startContainer ? range.startOffset : 0
    const to = n === range.endContainer ? range.endOffset : text.length
    const part = text.slice(from, to)
    if (!part) return []
    return [document.createTextNode(pre ? part : part.replace(/\s+/g, ' '))]
  }
  if (!isEl(n)) return []
  // A pull request drawn as its result is, on paper, the link it was.
  if (n.dataset.pullLink !== undefined && n.dataset.href) {
    const a = document.createElement('a')
    a.setAttribute('href', n.dataset.href)
    a.textContent = n.dataset.title || n.dataset.href
    return [a]
  }
  if (n.matches(SKIP)) return []
  const kids = [...n.childNodes].flatMap((c) => prune(c, range, pre || n.tagName === 'PRE'))
  if (n.tagName === 'INPUT' && n.getAttribute('type') === 'checkbox')
    return [document.createTextNode((n as HTMLInputElement).checked ? '[x]' : '[ ]')]
  if (!KEEP.has(n.tagName)) return kids
  const leaf = n.tagName === 'BR' || n.tagName === 'HR' || n.tagName === 'IMG'
  // A cell with nothing in it still holds its column.
  const cell = n.tagName === 'TD' || n.tagName === 'TH'
  if (!leaf && !cell && !kids.some((k) => isEl(k) || k.nodeValue?.trim() || (pre && k.nodeValue))) {
    // The space between two words that are each marked up is still a space.
    return kids.length && !isBlock(n) && n.tagName !== 'LI' ? kids : []
  }
  const out = document.createElement(n.tagName)
  for (const name of ['href', 'src', 'alt'])
    if (n.hasAttribute(name)) out.setAttribute(name, n.getAttribute(name)!)
  const lang = n.tagName === 'CODE' && /language-([\w+#-]+)/.exec(n.className)
  if (lang) out.className = lang[0]
  if (cell && n.style.textAlign) out.style.textAlign = n.style.textAlign
  if (n.tagName === 'OL') {
    // Counted from the first item taken, not from one.
    const items = [...n.children].filter((c) => c.tagName === 'LI')
    const first = items.findIndex((c) => prune(c, range).length)
    const start = Number(n.getAttribute('start') ?? 1) + Math.max(0, first)
    if (start !== 1) out.setAttribute('start', String(start))
  }
  out.append(...kids)
  return [out]
}

// ---- bare elements as markdown ----

const longestRun = (s: string) => Math.max(0, ...(s.match(/`+/g) ?? []).map((r) => r.length))

function inline(nodes: Node[]): string {
  return nodes
    .map((n) => {
      if (!isEl(n)) return n.nodeValue ?? ''
      const kids = inline([...n.childNodes])
      // Marks sit against their words: `**word** `, never `**word **`.
      const wrap = (m: string) => kids.replace(/^(\s*)([\s\S]*?)(\s*)$/, (_, a: string, b: string, c: string) => (b ? `${a}${m}${b}${m}${c}` : a + c))
      switch (n.tagName) {
        case 'STRONG':
          return wrap('**')
        case 'EM':
          return wrap('*')
        case 'DEL':
          return wrap('~~')
        case 'CODE': {
          const run = longestRun(kids)
          const tick = '`'.repeat(run + 1)
          return run ? `${tick} ${kids} ${tick}` : tick + kids + tick
        }
        case 'BR':
          return '\n'
        case 'IMG':
          return `![${n.getAttribute('alt') ?? ''}](${n.getAttribute('src') ?? ''})`
        case 'A': {
          const href = n.getAttribute('href') ?? ''
          return !href || href === kids || href === `mailto:${kids}` || href === `http://${kids}` ? kids : `[${kids}](${href})`
        }
        default:
          return kids
      }
    })
    .join('')
}

const tidy = (s: string) => s.replace(/ *\n */g, '\n').trim()

// Children in order, neighbouring words gathered into one run.
function runs(n: Node): (HTMLElement | Node[])[] {
  const out: (HTMLElement | Node[])[] = []
  for (const c of n.childNodes) {
    const last = out[out.length - 1]
    if (isBlock(c)) out.push(c as HTMLElement)
    else if (Array.isArray(last)) last.push(c)
    else out.push([c])
  }
  return out.filter((r) => !Array.isArray(r) || r.some((x) => isEl(x) || x.nodeValue?.trim()))
}

function blocks(n: Node): { text: string; list: boolean }[] {
  return runs(n).flatMap((r) => {
    const one = (text: string, list = false) => (text ? [{ text, list }] : [])
    if (Array.isArray(r)) return one(tidy(inline(r)))
    if (LISTS.has(r.tagName)) return one(list(r), true)
    if (/^H\d$/.test(r.tagName)) return one(`${'#'.repeat(Number(r.tagName[1]))} ${tidy(inline([...r.childNodes]))}`)
    switch (r.tagName) {
      case 'PRE': {
        const code = (r.textContent ?? '').replace(/\n$/, '')
        const fence = '`'.repeat(Math.max(3, longestRun(code) + 1))
        const lang = r.querySelector('code')?.className.replace('language-', '') ?? ''
        return one(`${fence}${lang}\n${code}\n${fence}`)
      }
      case 'HR':
        return one('---')
      case 'TABLE':
        return one(table(r))
      case 'BLOCKQUOTE':
        return one(join(blocks(r)).replace(/^(?=.)/gm, '> ').replace(/^$/gm, '>'))
      case 'P':
        return one(tidy(inline([...r.childNodes])))
      default:
        return blocks(r)
    }
  })
}

const join = (bs: { text: string; list: boolean }[], tight = false) =>
  bs.map((b, i) => (i ? (tight && b.list ? '\n' : '\n\n') : '') + b.text).join('')

function list(l: HTMLElement): string {
  let n = Number(l.getAttribute('start') ?? 1)
  return [...l.children]
    .map((li) => {
      // Only a list inside it was taken: that list stands for the item.
      const all = blocks(li)
      if (all.length === 1 && all[0].list) return (n++, all[0].text)
      const mark = l.tagName === 'OL' ? `${n++}. ` : '- '
      return mark + join(all, true).replace(/\n(?=.)/g, `\n${' '.repeat(mark.length)}`)
    })
    .join('\n')
}

function table(t: HTMLElement): string {
  const cells = [...t.querySelectorAll('tr')].map((r) => [...r.children] as HTMLElement[])
  const rows = cells.map((r) => r.map((c) => tidy(inline([...c.childNodes])).replace(/\n/g, ' ')))
  // A few cells of one row are for a spreadsheet, not a table.
  if (rows.length === 1) return rows[0].join('\t')
  const text = rows.map((r) => r.map((c) => c.replace(/\|/g, '\\|')))
  const cols = Math.max(...text.map((r) => r.length))
  const align = Array.from({ length: cols }, (_, i) => cells[0][i]?.style.textAlign ?? '')
  const wide = Array.from({ length: cols }, (_, i) => Math.max(3, ...text.map((r) => (r[i] ?? '').length)))
  const line = (r: string[]) =>
    `| ${wide.map((w, i) => (align[i] === 'right' ? (r[i] ?? '').padStart(w) : (r[i] ?? '').padEnd(w))).join(' | ')} |`
  const rule = wide.map((w, i) =>
    align[i] === 'right' ? `${'-'.repeat(w - 1)}:` : align[i] === 'center' ? `:${'-'.repeat(w - 2)}:` : '-'.repeat(w),
  )
  return [line(text[0]), line(rule), ...text.slice(1).map(line)].join('\n')
}

// The blocks of text taken, or null once there is more than one.
function only(root: Node): Node | null {
  const found: Node[] = []
  const walk = (n: Node) => {
    for (const r of runs(n)) {
      if (Array.isArray(r)) {
        // An item's or a cell's own words: the element is their block.
        const holds = r.filter(isEl).filter((e) => /^(LI|T[DHR]|THEAD|TBODY)$/.test(e.tagName))
        if (holds.length) holds.forEach(walk)
        else {
          const run = document.createElement('div')
          run.append(...r.map((x) => x.cloneNode(true)))
          found.push(run)
        }
      } else if (r.tagName === 'PRE' || r.tagName === 'P' || /^H\d$/.test(r.tagName)) found.push(r)
      else walk(r)
    }
  }
  walk(root)
  return found.length === 1 ? found[0] : null
}

/** What `range`, inside `within`, copies as; null when nothing in it is text. */
export function copied(range: Range, within: Element): { text: string; html: string } | null {
  let from: Node = range.commonAncestorContainer
  if (!within.contains(from)) return null
  // Items or rows taken alone are still a list or a table.
  const near = (isEl(from) ? from : from.parentElement)?.closest('ul, ol, table, pre, p, h1, h2, h3, h4, h5, h6')
  if (near && within.contains(near)) from = near
  const root = document.createElement('div')
  root.append(...prune(from, range))
  if (!root.textContent?.trim() && !root.querySelector('img')) return null
  const one = only(root)
  if (one) {
    const pre = isEl(one) && one.tagName === 'PRE'
    const text = pre ? (one.textContent ?? '') : tidy(plain(one))
    return { text, html: pre ? (one).outerHTML : (one as HTMLElement).innerHTML }
  }
  return { text: join(blocks(root)), html: root.innerHTML }
}

const plain = (n: Node): string =>
  isEl(n) ? (n.tagName === 'BR' ? '\n' : [...n.childNodes].map(plain).join('')) : (n.nodeValue ?? '')

export function copyFrom(e: ClipboardEvent<HTMLElement>) {
  // A field in the conversation (an answer being typed) copies as fields do.
  if ((e.target as Element).closest?.('input, textarea, [contenteditable=true]')) return
  const sel = window.getSelection()
  if (!sel || sel.isCollapsed || sel.rangeCount !== 1) return
  const c = copied(sel.getRangeAt(0), e.currentTarget)
  if (!c) return
  e.clipboardData.setData('text/plain', c.text)
  e.clipboardData.setData('text/html', c.html)
  e.preventDefault()
}
