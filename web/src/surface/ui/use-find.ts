import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import type { Virtualizer } from '@tanstack/react-virtual'
import { useS, useSurface } from '../hooks'
import type { Item } from '../store/transcript'
import { fold, plain, spansOf } from './find-text'
import { sums, view, where } from '../store/fold-mock'

// Work 193: ⌘F in a thread. The browser's own find sees only the messages drawn, a screen or two;
// this one reads the thread back to its start and goes from message to message. The words are painted
// with the CSS highlight API, so the messages themselves are not touched.

export function useFind(o: {
  sid: string
  convo: { items: Item[]; loaded: boolean; hasEarlier: boolean }
  rows: { key: string }[]
  v: Virtualizer<HTMLDivElement, Element>
  ref: RefObject<HTMLDivElement | null>
  unpin: () => void
}) {
  const { sid, convo, rows, v, ref, unpin } = o
  const surface = useSurface()
  const state = useS((s) => (s.find?.sid === sid ? s.find : null))
  // The message the reader is at.
  const [now, setNow] = useState<string | null>(null)
  // The words an earlier page could not be read for.
  const [stuck, setStuck] = useState<string | null>(null)
  const typed = fold(state?.q ?? '').trim().replace(/\s+/g, ' ')
  // One letter is in every message.
  const words = typed.length < 2 ? '' : typed

  // Each message's words, kept while its text stands: a running turn makes the items anew many times a second.
  const [texts] = useState(() => new Map<string, { text: string; words: string }>())
  const found = useMemo(() => {
    const keys: string[] = []
    if (!words) return keys
    for (const i of convo.items) {
      if (i.kind !== 'user' && i.kind !== 'agent') continue
      let t = texts.get(i.key)
      if (t?.text !== i.text) texts.set(i.key, (t = { text: i.text, words: fold(plain(i.text)).replace(/[^\S\n]+|(?<!\n)\n(?!\n)/g, ' ') }))
      if (t.words.includes(words)) keys.push(i.key)
      // MOCK 204: a summary is a hit only when its turn's originals have none; it comes where the turn is.
      if (i.kind === 'user') {
        const sum = sums.find((x) => x.row === `fold-${i.key}`)
        const has = (text: string) => fold(plain(text)).replace(/\s+/g, ' ').includes(words)
        if (sum && has(sum.text) && !convo.items.some((o) => sum.of.includes(o.key) && (o.kind === 'agent' || o.kind === 'user') && has(o.text))) keys.push(sum.key)
      }
    }
    return keys
  }, [convo.items, words, texts])
  const at = now === null ? -1 : found.indexOf(now)

  // The whole thread is looked through: what is not read yet is read while the bar has words.
  useEffect(() => {
    if (!words || !convo.loaded || !convo.hasEarlier) return
    let live = true
    void surface.earlier(sid).then((page) => {
      if (live) setStuck(page ? null : words)
    })
    return () => {
      live = false
    }
  }, [surface, sid, words, convo.loaded, convo.hasEarlier, convo.items])

  const go = (key: string) => {
    setNow(key)
    unpin()
    // MOCK 204: a hit inside a summarised turn opens it while find is there.
    const inside = where.get(key)
    view.found(inside?.turn ?? null)
    const held = inside?.row ?? sums.find((x) => x.key === key)?.row ?? (rows.some((r) => r.key === key) ? key : `fold-${key}`)
    const row = rows.findIndex((r) => r.key === held)
    if (row >= 0) v.scrollToIndex(row, { align: 'center' })
    // A long message: its first match comes to the middle once the row is drawn.
    let tries = 0
    const settle = () => {
      const el = ref.current
      const r = el && rangesIn(el, words).find((x) => x.key === key)?.range.getBoundingClientRect()
      if (el && r) {
        const box = el.getBoundingClientRect()
        if (r.top < box.top + 40 || r.bottom > box.bottom - 40) el.scrollTop += r.top - box.top - box.height / 2
      }
      if (++tries < 5) requestAnimationFrame(settle)
    }
    requestAnimationFrame(settle)
  }

  // New words: the message the reader is at if they are in it, else the first from the top of the view on.
  const begun = useRef('')
  useEffect(() => {
    if (!words) begun.current = ''
    if (!words) view.found(null)
    if (!words || !found.length || !convo.loaded || begun.current === words) return
    begun.current = words
    const top = v.getVirtualItems().find((i) => i.end > (v.scrollOffset ?? 0))?.index ?? 0
    const below = new Set(rows.slice(top).map((r) => r.key))
    go(at >= 0 ? found[at] : (found.find((k) => below.has(k)) ?? found[found.length - 1]))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [words, found, convo.loaded])

  // Painted after every render: the rows drawn change as the reader scrolls.
  useLayoutEffect(() => {
    if (typeof Highlight === 'undefined' || !ref.current) return
    if (!words) return clear()
    const all = rangesIn(ref.current, words)
    CSS.highlights.set('find', new Highlight(...all.filter((r) => r.key !== now).map((r) => r.range)))
    CSS.highlights.set('find-now', new Highlight(...all.filter((r) => r.key === now).map((r) => r.range)))
  })
  useEffect(() => clear, [])

  return {
    on: !!state,
    n: state?.n ?? 0,
    q: state?.q ?? '',
    looked: words !== '',
    reading: !!words && convo.hasEarlier && stuck !== words,
    // Part of the thread could not be read.
    part: !!words && convo.hasEarlier && stuck === words,
    count: found.length,
    at,
    set: (q: string) => surface.openFind(q),
    step: (by: 1 | -1) => {
      if (found.length) go(found[(Math.max(at, by > 0 ? -1 : 0) + by + found.length) % found.length])
    },
    close: () => surface.closeFind(),
  }
}

function clear() {
  if (typeof Highlight === 'undefined') return
  CSS.highlights.delete('find')
  CSS.highlights.delete('find-now')
}

// Each place the words are drawn, by message.
function rangesIn(el: HTMLElement, words: string) {
  const out: { key: string; range: Range }[] = []
  for (const row of el.querySelectorAll<HTMLElement>('[data-row-key]')) {
    const body = row.querySelector('[data-find]')
    if (!body) continue
    const walk = document.createTreeWalker(body, NodeFilter.SHOW_TEXT, (n) =>
      n.parentElement?.closest('button') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
    )
    const nodes: { node: Text; from: number }[] = []
    let text = ''
    while (walk.nextNode()) {
      const node = walk.currentNode as Text
      nodes.push({ node, from: text.length })
      text += node.data
    }
    const point = (i: number, end: boolean) => {
      const n = nodes.filter((x) => (end ? x.from < i : x.from <= i)).pop()!
      return [n.node, i - n.from] as const
    }
    for (const [from, to] of spansOf(text, [words])) {
      const range = document.createRange()
      range.setStart(...point(from, false))
      range.setEnd(...point(to, true))
      out.push({ key: row.dataset.rowKey!, range })
    }
  }
  return out
}
