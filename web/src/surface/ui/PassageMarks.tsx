import { useEffect, useMemo, useRef, useState } from 'react'
import { THREAD_DEPTH_MAX } from '@opencomputer/sdk/computer'
import { useS, useSurface, useThread } from '../hooks'
import { findPassage, removeMark, ThreadLink, useRefs, type Ref } from './links'
import { Acts, FLOAT, type Target } from './point'
import { ToPicker } from './ToPicker'

// PROTOTYPE (work 194): a highlight is not something kept by hand. A passage is marked while
// something points at it: it was sent elsewhere, quoted, or linked from another thread. The mark
// is where the links to a thread are read in place: a click on it says what points here.
// A whole message pointed at has a thin bar in its margin instead.

type Group = { key: string; at: number; q: string | null; refs: Ref[] }
type Shown = { group: Group; body: HTMLElement; range: Range | null }
// `top`, `bottom`: the passage; `x`: its middle.
type Card = { key: string; top: number; bottom: number; x: number; target: Target }

const inside = (b: DOMRect, x: number, y: number) => x >= b.left - 1 && x <= b.right + 1 && y >= b.top - 1 && y <= b.bottom + 1

export function PassageMarks({ sid }: { sid: string }) {
  const refs = useRefs()
  const events = useS((s) => s.convos[sid]?.events)
  const arrive = useS((s) => (s.arrive?.sid === sid ? s.arrive : null))
  const groups = useMemo(() => {
    const out = new Map<string, Group>()
    for (const r of refs) {
      if (r.to !== sid || r.at === null) continue
      const key = `${r.at}|${r.q ?? ''}`
      const g = out.get(key) ?? { key, at: r.at, q: r.q, refs: [] }
      g.refs.push(r)
      out.set(key, g)
    }
    return [...out.values()]
  }, [refs, sid])
  const shown = useRef<Shown[]>([])
  const pulsed = useRef(0)
  const [card, setCard] = useState<Card | null>(null)
  const live = useRef({ groups, events, arrive })
  live.current = { groups, events, arrive }

  useEffect(() => {
    const root = document.querySelector<HTMLElement>(`[data-highlight="${sid}"]`)
    if (!root) return
    const bodyOf = (at: number) => {
      const ev = live.current.events?.find((e) => e.seq === at)
      if (!ev) return null
      const kind = ev.type === 'message.received' ? 'user' : 'agent'
      const row = root.querySelector<HTMLElement>(`[data-msg="${kind}"][data-time="${ev.createdAt}"]`)
      const body = row?.querySelector<HTMLElement>('[data-msg-body]')
      return body ? { body, text: row?.querySelector<HTMLElement>('[data-msg-text]') ?? body } : null
    }
    // The passage arrived at shows itself once, then settles to how a marked passage rests.
    const pulse = (body: HTMLElement, range: Range | null) => {
      const base = body.getBoundingClientRect()
      const rects = range ? [...range.getClientRects()].filter((b) => b.width > 1) : [base]
      for (const b of rects) {
        const d = document.createElement('div')
        d.className = 'point-pulse'
        d.style.cssText = `left:${b.left - base.left - 2}px;top:${b.top - base.top - 1}px;width:${b.width + 4}px;height:${b.height + 2}px`
        body.appendChild(d)
        setTimeout(() => d.remove(), 2200)
      }
    }
    const pass = () => {
      root.querySelectorAll('[data-pointed]').forEach((el) => el.removeAttribute('data-pointed'))
      const next: Shown[] = []
      for (const group of live.current.groups) {
        const m = bodyOf(group.at)
        if (!m) continue
        const range = group.q ? findPassage(m.text, group.q) : null
        // A passage whose words are no longer found still marks its message.
        if (!range) m.body.setAttribute('data-pointed', group.key)
        next.push({ group, body: m.body, range })
      }
      shown.current = next
      if ('highlights' in CSS) {
        const ranges = next.flatMap((s) => (s.range ? [s.range] : []))
        if (ranges.length) CSS.highlights.set('point', new Highlight(...ranges))
        else CSS.highlights.delete('point')
      }
      const a = live.current.arrive
      if (a && a.q && a.at !== null && pulsed.current !== a.n) {
        const m = bodyOf(a.at)
        if (m) {
          pulsed.current = a.n
          // After the page has scrolled there.
          setTimeout(() => m.body.isConnected && pulse(m.body, findPassage(m.text, a.q!)), 120)
        }
      }
    }
    let raf = 0
    const soon = () => {
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(pass)
    }
    soon()
    // Rows come and go as the list scrolls: the marks follow what is drawn.
    const mo = new MutationObserver((list) => {
      if (list.some((m) => [...m.addedNodes, ...m.removedNodes].some((n) => !(n instanceof HTMLElement && n.className === 'point-pulse')))) soon()
    })
    mo.observe(root, { childList: true, subtree: true })

    const hit = (x: number, y: number): { s: Shown; b: DOMRect } | null => {
      for (const s of shown.current) {
        if (!s.range) continue
        for (const b of s.range.getClientRects()) if (inside(b, x, y)) return { s, b }
      }
      return null
    }
    const click = (e: MouseEvent) => {
      const t = e.target instanceof Element ? e.target : null
      if (!t || t.closest('a, button, [data-point-card], [data-highlight-bar]') || !getSelection()?.isCollapsed) return
      const h = hit(e.clientX, e.clientY)
      if (h) {
        const all = h.s.range!.getBoundingClientRect()
        return setCard({ key: h.s.group.key, top: all.top, bottom: all.bottom, x: all.left + all.width / 2, target: { at: h.s.group.at, text: h.s.range!.toString().trim(), whole: false } })
      }
      // The bar in the margin is drawn by the message's own element, left of it.
      const body = t.closest<HTMLElement>('[data-pointed]')
      const s = body && shown.current.find((x) => !x.range && x.body === body)
      if (!body || !s || t !== body) return
      const b = body.getBoundingClientRect()
      if (e.clientX >= b.left) return
      const text = (body.querySelector<HTMLElement>('[data-msg-text]') ?? body).innerText.trim()
      setCard({ key: s.group.key, top: b.top, bottom: b.bottom, x: b.left + 100, target: { at: s.group.at, text, whole: true } })
    }
    let over = false
    const move = (e: MouseEvent) => {
      const now = !!hit(e.clientX, e.clientY) && !(e.target instanceof Element && e.target.closest('a, button'))
      if (now === over) return
      over = now
      root.style.cursor = now ? 'pointer' : ''
    }
    const away = (e: MouseEvent) => {
      if (e.target instanceof Element && e.target.closest('[data-point-card], [data-radix-popper-content-wrapper]')) return
      setCard(null)
    }
    const key = (e: KeyboardEvent) => e.key === 'Escape' && setCard(null)
    const scroll = () => setCard(null)
    document.addEventListener('click', click)
    document.addEventListener('mousedown', away)
    document.addEventListener('keydown', key)
    root.addEventListener('mousemove', move)
    root.addEventListener('scroll', scroll, true)
    return () => {
      cancelAnimationFrame(raf)
      mo.disconnect()
      document.removeEventListener('click', click)
      document.removeEventListener('mousedown', away)
      document.removeEventListener('keydown', key)
      root.removeEventListener('mousemove', move)
      root.removeEventListener('scroll', scroll, true)
      root.style.cursor = ''
      root.querySelectorAll('[data-pointed]').forEach((el) => el.removeAttribute('data-pointed'))
      if ('highlights' in CSS) CSS.highlights.delete('point')
    }
  }, [sid, groups, events, arrive])

  // While the card is open the message's own marks stay away: one set at a time.
  const open = !!card
  useEffect(() => {
    const root = document.querySelector<HTMLElement>(`[data-highlight="${sid}"]`)
    if (!root || !open) return
    root.setAttribute('data-point-open', '')
    return () => root.removeAttribute('data-point-open')
  }, [sid, open])

  const group = card && groups.find((g) => g.key === card.key)
  if (!card || !group) return null
  // The bar a selection has, in the same place, now on a kept passage: its colour is on, and under
  // it is what points here, when anything does. Above the passage, so the text under it stays read.
  const by = group.refs.filter((r) => r.how !== 'mark')
  const hand = group.refs.find((r) => r.how === 'mark')
  const W = by.length ? 288 : card.target.whole ? 146 : 172
  const left = Math.min(Math.max(card.x - W / 2, 8), innerWidth - W - 8)
  const above = card.top > 60 + by.length * 28
  return (
    <div
      data-point-card
      role="dialog"
      aria-label="This highlight"
      className={`${FLOAT} animate-in fade-in-0 zoom-in-97 ease-snappy fixed z-50 max-w-[calc(100vw-1rem)] text-[13px] leading-5 duration-150 ${above ? 'origin-bottom' : 'origin-top'}`}
      style={{ left, width: by.length ? W : undefined, ...(above ? { bottom: innerHeight - card.top + 8 } : { top: card.bottom + 8 }) }}
    >
      {by.length > 0 && (
        <div className="border-foreground/8 flex flex-col border-b py-0.5 pr-1.5 pl-3">
          {by.map((r, i) => (
            <Pointer key={i} r={r} sid={sid} close={() => setCard(null)} />
          ))}
        </div>
      )}
      <div className="flex items-center p-[3px]">
        <Acts
          sid={sid}
          target={() => card.target}
          after={() => setCard(null)}
          what={card.target.whole ? 'message' : 'passage'}
          side={above ? 'top' : 'bottom'}
          mark={
            card.target.whole
              ? undefined
              : { on: true, kept: !hand || by.length > 0, toggle: () => hand && hand.at !== null && hand.q && removeMark(sid, hand.at, hand.q) }
          }
        />
      </div>
    </div>
  )
}

// One thing that points at the passage, on one line: where it went, or what links to it. The
// sentence it stands in is in the thread's own list of links.
function Pointer({ r, sid, close }: { r: Ref; sid: string; close: () => void }) {
  const surface = useSurface()
  const thread = useThread(sid)
  const filed = useS((s) => (r.filed ? (s.filed[r.filed.origin] ?? []).find((f) => f.key === r.filed!.key) : undefined))
  const own = r.from === sid
  const label =
    r.how === 'draft' ? 'Quoted in' : r.how === 'look' ? 'Sent to' : r.how === 'quote' ? (own ? 'Quoted' : 'Quoted in') : 'Linked from'
  let where = r.from ? <ThreadLink id={r.from} at={r.how === 'draft' ? null : r.fromAt} /> : null
  if (r.how === 'draft' && (own || !r.from)) where = <>{own ? 'the box below' : 'the box at home'}</>
  else if (r.how === 'look' && !r.from) where = <span className="text-muted-foreground">finding where…</span>
  else if (own)
    where = (
      <button
        type="button"
        className="decoration-foreground/30 hover:decoration-foreground cursor-pointer underline underline-offset-[3px]"
        onClick={() => {
          close()
          surface.openThread(sid, { at: r.fromAt, call: null })
        }}
      >
        later in this thread
      </button>
    )
  return (
    <div className="flex h-7 items-center gap-1.5">
      <span className="text-muted-foreground flex-none">{label}</span>
      <span className="min-w-0 flex-1 truncate">{where}</span>
      {r.how === 'look' && filed?.id && thread && (
        <ToPicker
          correcting
          thread={thread}
          value={null}
          onChange={(to) => {
            surface.refile(sid, filed, to)
            close()
          }}
          onPicked={() => {}}
          canNest={thread.depth < THREAD_DEPTH_MAX}
        />
      )}
    </div>
  )
}
