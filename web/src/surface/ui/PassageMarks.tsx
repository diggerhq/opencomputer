import { useEffect, useMemo, useRef, useState } from 'react'
import { THREAD_DEPTH_MAX, type HighlightRow } from '@opencomputer/sdk/computer'
import { Button } from '@/components/ui/button'
import { useHighlights, useS, useSurface, useThread } from '../hooks'
import type { RouteView } from '../store/routes'
import { sentOf } from '../store/passage'
import { messageKeyOf } from '../store/transcript'
import { PassageActs } from './Acts'
import { copied } from './copy'
import { findPassage } from './find-passage'
import { ThreadLink } from './ThreadLink'
import { ToPicker } from './ToPicker'
import { FLOAT, barWidth, usePoint } from './use-point'

// Work 194: a thread's highlights, drawn over its words by the browser (CSS highlights), so the text
// itself is not touched. A click on one shows the bar a selection has, and where it was sent. The
// passage a link leads to shows itself once on arrival.

type Shown = { row: HighlightRow; el: HTMLElement; range: Range }
type Card = { id: string; top: number; bottom: number; x: number; text: string }

const inside = (b: DOMRect, x: number, y: number) => x >= b.left - 1 && x <= b.right + 1 && y >= b.top - 1 && y <= b.bottom + 1

export function PassageMarks({ sid }: { sid: string }) {
  const surface = useSurface()
  const events = useS((s) => s.convos[sid]?.events)
  const arrive = useS((s) => (s.arrive?.sid === sid ? s.arrive : null))
  const rows = useHighlights(sid)
  const [card, setCard] = useState<Card | null>(null)
  const live = useRef({ rows, events, arrive })
  const redraw = useRef(() => {})

  useEffect(() => {
    live.current = { rows, events, arrive }
    redraw.current()
  }, [rows, events, arrive])

  useEffect(() => {
    const root = document.querySelector<HTMLElement>(`[data-highlight="${sid}"]`)
    if (!root) return
    let shown: Shown[] = []
    // The arrival already shown.
    let pulsed = 0
    const textOf = (at: number) => {
      const ev = live.current.events?.find((e) => e.seq === at)
      const key = ev && messageKeyOf(ev)
      return key ? root.querySelector<HTMLElement>(`[data-msg="${CSS.escape(key)}"] [data-msg-text]`) : null
    }
    const pulse = (el: HTMLElement, q: string) => {
      const body = el.closest<HTMLElement>('[data-msg-body]')
      if (!body?.isConnected) return
      const base = body.getBoundingClientRect()
      // Words no longer found leave the message itself.
      const rects = [...(findPassage(el, q)?.getClientRects() ?? [])].filter((b) => b.width > 1)
      for (const b of rects.length ? rects : [base]) {
        const d = document.createElement('div')
        d.className = 'point-pulse'
        d.style.cssText = `left:${b.left - base.left - 2}px;top:${b.top - base.top - 1}px;width:${b.width + 4}px;height:${b.height + 2}px`
        body.append(d)
        setTimeout(() => d.remove(), 2200)
      }
    }
    const draw = () => {
      shown = live.current.rows.flatMap((row) => {
        const el = textOf(row.atSeq)
        const range = el && findPassage(el, row.passage)
        return el && range ? [{ row, el, range }] : []
      })
      if (typeof Highlight !== 'undefined' && 'highlights' in CSS) {
        if (shown.length) CSS.highlights.set('point', new Highlight(...shown.map((s) => s.range)))
        else CSS.highlights.delete('point')
      }
      const a = live.current.arrive
      if (a?.q && a.at !== null && pulsed !== a.n) {
        const el = textOf(a.at)
        const q = a.q
        if (el) {
          pulsed = a.n
          // Once the page has scrolled there.
          setTimeout(() => pulse(el, q), 120)
        }
      }
    }
    let raf = 0
    const soon = () => {
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(draw)
    }
    redraw.current = soon
    soon()
    // Rows come and go as the list scrolls: the marks follow what is drawn.
    const ours = (n: Node) => n instanceof HTMLElement && n.className === 'point-pulse'
    const seen = new MutationObserver((list) => {
      if (list.some((m) => [...m.addedNodes, ...m.removedNodes].some((n) => !ours(n)))) soon()
    })
    const conversation = root.querySelector('[data-conversation]')
    if (conversation) seen.observe(conversation, { childList: true, characterData: true, subtree: true })

    const hit = (e: MouseEvent): Shown | null => {
      const t = e.target instanceof Element ? e.target : null
      if (!t?.closest('[data-msg-text]') || t.closest('a, button')) return null
      // The shortest one there: a highlight within another can still be reached.
      return (
        shown
          .filter((s) => s.el.contains(t) && [...s.range.getClientRects()].some((b) => inside(b, e.clientX, e.clientY)))
          .sort((a, b) => a.range.toString().length - b.range.toString().length)[0] ?? null
      )
    }
    const click = (e: MouseEvent) => {
      if (!getSelection()?.isCollapsed) return
      const s = hit(e)
      if (!s) return
      const all = s.range.getBoundingClientRect()
      setCard({ id: s.row.id, top: all.top, bottom: all.bottom, x: all.left + all.width / 2, text: copied(s.range, s.el)?.text ?? s.row.passage })
    }
    const move = (e: MouseEvent) => {
      root.style.cursor = shown.length && hit(e) ? 'pointer' : ''
    }
    const away = (e: Event) => {
      if (e.target instanceof Element && e.target.closest('[data-point-card], [data-radix-popper-content-wrapper]')) return
      setCard(null)
    }
    root.addEventListener('click', click)
    root.addEventListener('mousemove', move)
    root.addEventListener('scroll', away, true)
    document.addEventListener('mousedown', away)
    return () => {
      cancelAnimationFrame(raf)
      redraw.current = () => {}
      seen.disconnect()
      root.removeEventListener('click', click)
      root.removeEventListener('mousemove', move)
      root.removeEventListener('scroll', away, true)
      document.removeEventListener('mousedown', away)
      root.style.cursor = ''
      if ('highlights' in CSS) CSS.highlights.delete('point')
      setCard(null)
    }
  }, [sid])

  const row = card && rows.find((h) => h.id === card.id)
  // While it is open the message's own marks stay away, and Escape closes it, not the pane.
  const open = !!row
  useEffect(() => {
    const root = document.querySelector<HTMLElement>(`[data-highlight="${sid}"]`)
    if (!root || !open) return
    root.setAttribute('data-point-open', '')
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || (e.target instanceof Element && e.target.closest('[data-radix-popper-content-wrapper]'))) return
      e.stopPropagation()
      setCard(null)
    }
    document.addEventListener('keydown', key, true)
    return () => {
      root.removeAttribute('data-point-open')
      document.removeEventListener('keydown', key, true)
    }
  }, [sid, open])

  return card && row ? <Open key={row.id} card={card} row={row} close={() => setCard(null)} canLink={surface.canLink} /> : null
}

function Open({ card, row, close, canLink }: { card: Card; row: HighlightRow; close: () => void; canLink: boolean }) {
  const surface = useSurface()
  const sid = row.sessionId
  const point = usePoint(sid)
  const ops = useS((s) => s.rows.op)
  const sent = useMemo(() => sentOf(ops.values(), sid, row.atSeq, row.passage), [ops, sid, row])
  const target = { parts: [{ at: row.atSeq, q: row.passage }], text: card.text }
  const W = sent.length ? 288 : barWidth(canLink, matchMedia('(pointer: coarse)').matches)
  const left = Math.min(Math.max(card.x - W / 2, 8), innerWidth - W - 8)
  // Above the passage, so the text under it stays read.
  const above = card.top > 60 + sent.length * 28
  const then = (fn: () => void) => () => {
    fn()
    close()
  }
  return (
    <div
      data-point-card
      role="dialog"
      aria-label="This highlight"
      className={`${FLOAT} animate-in fade-in-0 zoom-in-97 ease-snappy fixed z-50 max-w-[calc(100vw-1rem)] overflow-hidden text-[13px] leading-5 duration-150 ${above ? 'origin-bottom' : 'origin-top'}`}
      style={{ left, width: sent.length ? W : undefined, ...(above ? { bottom: innerHeight - card.top + 8 } : { top: card.bottom + 8 }) }}
    >
      {sent.length > 0 && (
        <div className="border-foreground/8 flex flex-col border-b py-0.5 pr-1.5 pl-3">
          {sent.map((r) => (
            <Sent key={r.id} r={r} close={close} />
          ))}
        </div>
      )}
      <div className="flex items-stretch">
        <PassageActs
          lit
          onMark={then(() => surface.highlight(sid, row.atSeq, row.passage, false))}
          onCopy={then(() => point.copy(target))}
          onLook={then(() => point.look(target))}
          side={above ? 'top' : 'bottom'}
        />
      </div>
    </div>
  )
}

// Where the passage was sent, on one line, and Not that.
function Sent({ r, close }: { r: RouteView; close: () => void }) {
  const surface = useSurface()
  const from = useThread(r.from)
  const own = useS((s) => !!r.from && s.rows.session.get(r.from)?.owner.id === s.me)
  const inSlack = useS((s) => !!r.from && s.rows.session.get(r.from)?.origin.type === 'slack')
  return (
    <div className="flex h-7 items-center gap-1.5">
      {r.state === 'asking' || !r.to ? (
        <span className="text-muted-foreground">Finding its thread…</span>
      ) : (
        <>
          <span className="text-muted-foreground flex-none">{r.state === 'confirm' ? 'Send to' : 'Sent to'}</span>
          <span className="min-w-0 flex-1 truncate">
            <ThreadLink id={r.to} plain={<span>a thread</span>} />
          </span>
          {r.state === 'confirm' && (
            <Button size="sm" className="h-6 px-2 text-xs" onClick={() => surface.confirmRoute(r.id)}>
              Send
            </Button>
          )}
          <ToPicker
            from={r.from}
            onPick={(to) => {
              surface.correctRoute(r, to)
              close()
            }}
            onPicked={() => {}}
            canFork={!!from && !!own && !inSlack}
            canNest={!!from && !!own && from.depth < THREAD_DEPTH_MAX}
          />
        </>
      )}
    </div>
  )
}
