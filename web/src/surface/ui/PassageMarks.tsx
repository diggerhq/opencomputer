import { useEffect, useMemo, useRef, useState } from 'react'
import { THREAD_DEPTH_MAX } from '@opencomputer/sdk/computer'
import { useS, useSurface, useThread } from '../hooks'
import { findPassage, removeMark, ThreadLink, useRefs, type Ref } from './links'
import { ago } from './day-label'
import { Trio, type Target } from './point'
import { ToPicker } from './ToPicker'

// PROTOTYPE (work 194): a highlight is not something kept by hand. A passage is marked while
// something points at it: it was sent elsewhere, quoted, or linked from another thread. The mark
// is where the links to a thread are read in place: a click on it says what points here.
// A whole message pointed at has a thin bar in its margin instead.

type Group = { key: string; at: number; q: string | null; refs: Ref[] }
type Shown = { group: Group; body: HTMLElement; range: Range | null }
type Card = { key: string; top: number; left: number; target: Target }

const inside = (b: DOMRect, x: number, y: number) => x >= b.left - 1 && x <= b.right + 1 && y >= b.top - 1 && y <= b.bottom + 1

export function PassageMarks({ sid }: { sid: string }) {
  const surface = useSurface()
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
        return setCard({ key: h.s.group.key, top: all.bottom + 6, left: h.b.left, target: { at: h.s.group.at, text: h.s.range!.toString().trim(), whole: false } })
      }
      // The bar in the margin is drawn by the message's own element, left of it.
      const body = t.closest<HTMLElement>('[data-pointed]')
      const s = body && shown.current.find((x) => !x.range && x.body === body)
      if (!body || !s || t !== body) return
      const b = body.getBoundingClientRect()
      if (e.clientX >= b.left) return
      const text = (body.querySelector<HTMLElement>('[data-msg-text]') ?? body).innerText.trim()
      setCard({ key: s.group.key, top: Math.min(e.clientY + 10, b.bottom + 6), left: b.left - 12, target: { at: s.group.at, text, whole: true } })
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
  return (
    <div
      data-point-card
      role="dialog"
      aria-label="What points here"
      className="bg-popover text-popover-foreground border-foreground/12 animate-in fade-in-0 fixed z-50 w-72 max-w-[calc(100vw-1rem)] rounded-lg border text-sm shadow-[0_2px_10px_rgb(0_0_0/0.1)] duration-100"
      style={{ top: Math.min(card.top, innerHeight - 180), left: Math.min(Math.max(card.left, 8), innerWidth - 296) }}
    >
      <div className="flex flex-col gap-2 px-3 pt-2.5 pb-2">
        {group.refs.map((r, i) => (
          <Pointer key={i} r={r} sid={sid} close={() => setCard(null)} />
        ))}
      </div>
      <div className="border-foreground/8 flex items-center gap-px border-t px-1.5 py-1">
        <Trio sid={sid} small target={() => card.target} after={() => setCard(null)} what={card.target.whole ? 'message' : 'passage'} side="bottom" />
      </div>
    </div>
  )

}

// One thing that points at the passage: where it went, or what links to it.
function Pointer({ r, sid, close }: { r: Ref; sid: string; close: () => void }) {
const surface = useSurface()
  const thread = useThread(sid)
const filed = useS((s) => (r.filed ? (s.filed[r.filed.origin] ?? []).find((f) => f.key === r.filed!.key) : undefined))
const LABEL = 'text-muted-foreground text-meta'
if (r.how === 'mark')
  return (
    <div className="flex items-baseline gap-2">
      <div className="min-w-0 flex-1">
        Highlighted <span className={LABEL}>{r.when ? (ago(r.when) === 'now' ? 'just now' : `${ago(r.when)} ago`) : ''}</span>
      </div>
      <button
        type="button"
        data-act="unmark"
        className="text-muted-foreground hover:text-foreground text-meta cursor-pointer underline-offset-[3px] hover:underline"
        onClick={() => {
          if (r.at !== null && r.q) removeMark(sid, r.at, r.q)
          close()
        }}
      >
        Remove
      </button>
    </div>
  )
if (r.how === 'draft')
  return (
    <div>
      <div className={LABEL}>Quoted in a draft</div>
      {r.from === sid ? 'In the box below, not sent yet' : r.from ? <ThreadLink id={r.from} at={null} /> : 'In the box at home'}
    </div>
  )
if (r.how === 'look')
  return (
    <div className="flex items-start gap-1">
      <div className="min-w-0 flex-1">
        <div className={LABEL}>{r.from ? 'Sent to' : 'Sent elsewhere'}</div>
        {r.from ? <ThreadLink id={r.from} at={r.fromAt} /> : <span className="text-muted-foreground">Finding where it belongs…</span>}
      </div>
      {filed?.id && thread && (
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
if (r.how === 'quote' && r.from === sid)
  return (
    <div>
      <div className={LABEL}>Quoted</div>
      <button
        type="button"
        className="decoration-foreground/30 hover:decoration-foreground cursor-pointer underline underline-offset-[3px]"
        onClick={() => {
          close()
          surface.openThread(sid, { at: r.fromAt, call: null })
        }}
      >
        Later in this thread
      </button>
    </div>
  )
return (
  <div>
    <div className={LABEL}>{r.how === 'quote' ? 'Quoted in' : 'Linked from'}</div>
    {r.from && <ThreadLink id={r.from} at={r.fromAt} />}
    {r.how === 'link' && <div className="text-muted-foreground text-meta mt-0.5 line-clamp-2">{r.text}</div>}
  </div>
)
}
