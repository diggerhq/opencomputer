import { useMemo, useSyncExternalStore, type ReactElement } from 'react'
import { useS, useSurface, useThread } from '../hooks'
import { I } from './icons'
import { Mk } from './Mark'

// PROTOTYPE (work 194): a thread's address in a message is a link between two threads. It is drawn
// as the thread's name as it is now, with its state; the links of a thread, both ways, are read
// from the messages. Nothing is stored: the address in the text is the link.

// One address found in something written. `at`, `q`: the message and the passage in it that it
// points at. `how`: a passage sent elsewhere, one quoted, a plain link, or one still in a box.
export type Ref = {
  from: string | null
  fromAt: number | null
  to: string
  at: number | null
  q: string | null
  how: 'look' | 'quote' | 'link' | 'draft' | 'mark'
  text: string
  // A highlight made by hand: when.
  when?: number
  // The receipt of a passage sent elsewhere from the open thread, by which it is corrected.
  filed?: { origin: string; key: string }
}
export type Edge = Ref & { from: string }

// An app thread address, whatever its origin: `/t/<thread>?at=<event>&q=<passage>`.
export function threadRef(href: string | undefined): { id: string; at: number | null; q: string | null } | null {
  const m = /\/t\/(cs_[a-z0-9]+)(\?[^\s)#]*)?/.exec(href ?? '')
  if (!m) return null
  const p = new URLSearchParams((m[2] ?? '').replace(/&amp;/g, '&'))
  const at = Number.parseInt(p.get('at') ?? '', 10)
  return { id: m[1], at: Number.isFinite(at) ? at : null, q: Number.isFinite(at) ? p.get('q') || null : null }
}

// The words that name a passage in an address: all of a short one, the two ends of a long one.
export function passageKey(text: string): string {
  const t = text.replace(/\s+/g, ' ').trim()
  return t.length <= 150 ? t : `${t.slice(0, 80).trim()}…${t.slice(-50).trim()}`
}

export function ThreadLink({ id, at, q, plain }: { id: string; at: number | null; q?: string | null; plain?: ReactElement }) {
  const surface = useSurface()
  const t = useThread(id)
  if (!t) return plain ?? null
  return (
    <a
      href={surface.linkOf({ thread: id, at, q }) ?? '#'}
      data-thread-link={id}
      className="decoration-foreground/30 hover:decoration-foreground cursor-pointer underline underline-offset-[3px]"
      onClick={(e) => {
        if (e.metaKey || e.ctrlKey) return
        e.preventDefault()
        surface.openThread(id, { at, call: null, q })
      }}
    >
      {t.done ? (
        <span className="text-muted-foreground mr-1 inline-flex align-[-2px] [&_svg]:size-3">{I.check}</span>
      ) : (
        t.mark && <Mk mark={t.mark} small className="mr-1.5 align-[1px]" />
      )}
      {t.title}
    </a>
  )
}

// PROTOTYPE: the demo's conversations are loaded only once opened, so the links written into the
// demo data are named here too. The real thing reads them where messages are stored.
const THREE = 'Three threads are on it: Draft the billing page layout, Wire the billing API to Stripe and Send invoices by e-mail.'
export const SEED_PASSAGE = 'the desktop app only picks up a new UI the next time it starts'
const SEED: Ref[] = [
  { from: 'cs_zt3hr4eb8m5m5zp7', fromAt: null, to: 'cs_3pvsmyj1wb15ymvy', at: null, q: null, how: 'link', text: THREE },
  { from: 'cs_zt3hr4eb8m5m5zp7', fromAt: null, to: 'cs_3spt93q49avhm70y', at: null, q: null, how: 'link', text: THREE },
  { from: 'cs_zt3hr4eb8m5m5zp7', fromAt: null, to: 'cs_demo0invoices0', at: null, q: null, how: 'link', text: THREE },
  { from: 'cs_demo0invoices0', fromAt: 10, to: 'cs_3pvsmyj1wb15ymvy', at: 6, q: SEED_PASSAGE, how: 'link', text: 'The page each e-mail links to is in Draft the billing page layout.' },
]

// PROTOTYPE: a highlight made by hand, kept so it is there later. Here in the browser's storage,
// with one seeded; the real thing keeps it with the thread.
// `off`: taken away by the person, which also holds for a passage something points at: the link
// stays, its tint goes. Acting on the passage again brings it back.
export type Mark = { thread: string; at: number; q: string; when: number; off?: boolean }
const MARKS = 'oc.proto.marks.v1'
const SEED_MARKS: Mark[] = [{ thread: 'cs_3pvsmyj1wb15ymvy', at: 6, q: 'quit it and open it again', when: Date.now() - 2 * 86400e3 }]
let marks: Mark[] = (() => {
  try {
    const raw = localStorage.getItem(MARKS)
    return raw ? (JSON.parse(raw) as Mark[]) : SEED_MARKS
  } catch {
    return SEED_MARKS
  }
})()
const heard = new Set<() => void>()
function setMarks(next: Mark[]) {
  marks = next
  try {
    localStorage.setItem(MARKS, JSON.stringify(next))
  } catch {
    /* kept for this page only */
  }
  heard.forEach((f) => f())
}
const same = (m: Mark, thread: string, at: number, q: string) => m.thread === thread && m.at === at && m.q === q
export const addMark = (thread: string, at: number, q: string) =>
  marks.some((m) => same(m, thread, at, q) && !m.off) ||
  setMarks([...marks.filter((m) => !same(m, thread, at, q)), { thread, at, q, when: Date.now() }])
export const removeMark = (thread: string, at: number, q: string) => 
  setMarks([...marks.filter((m) => !same(m, thread, at, q)), { thread, at, q, when: Date.now(), off: true }])
export function useMarks(): Mark[] {
  return useSyncExternalStore(
    (f) => {
      heard.add(f)
      return () => heard.delete(f)
    },
    () => marks,
  )
}

const MD = /\[([^\]]*)\]\(([^)\s]*)\)/g

// Every address of a thread the client can see written: the seeded ones, those in loaded messages,
// what was sent elsewhere this session, and what waits in a box.
export function useRefs(): Ref[] {
  const convos = useS((s) => s.convos)
  const sessions = useS((s) => s.rows.session)
  const sent = useS((s) => s.sentFrom)
  const filed = useS((s) => s.filed)
  const drafts = useS((s) => s.drafts)
  const byHand = useMarks()
  return useMemo(() => {
    const out = new Map<string, Ref>()
    const put = (r: Ref) => {
      if (!sessions.has(r.to)) return
      const k = `${r.how === 'draft' || r.how === 'mark' ? r.how : (r.from ?? '')}|${r.to}|${r.at ?? ''}|${r.q ?? ''}`
      const was = out.get(k)
      // The same link seen twice: the one read from a stored message knows where it was written.
      if (!was) out.set(k, r)
      else out.set(k, { ...was, fromAt: was.fromAt ?? r.fromAt, filed: was.filed ?? r.filed })
    }
    SEED.forEach(put)
    for (const m of byHand) if (!m.off) put({ from: null, fromAt: null, to: m.thread, at: m.at, q: m.q, how: 'mark', text: m.q, when: m.when })
    const scan = (from: string | null, fromAt: number | null, text: string, more?: Partial<Ref>) => {
      if (!text.includes('/t/cs_')) return
      const look = text.startsWith('Look at this, from ')
      const quoting = /^> /m.test(text)
      for (const line of text.split('\n')) {
        for (const m of line.matchAll(MD)) {
          const ref = threadRef(m[2])
          if (!ref) continue
          const said = line
            .replace(MD, (_, label: string, href: string) => sessions.get(threadRef(href)?.id ?? '')?.title || label)
            .replace(/^[>\s]+/, '')
          put({
            from,
            fromAt,
            to: ref.id,
            at: ref.at,
            q: ref.q,
            how: look ? 'look' : quoting && line.startsWith('From [') ? 'quote' : 'link',
            text: said.length > 140 ? `${said.slice(0, 139)}…` : said,
            ...more,
          })
        }
      }
    }
    // A passage sent elsewhere is pointed at from the moment it is sent, before a place is found.
    for (const [origin, list] of Object.entries(filed))
      for (const f of list ?? []) scan(f.id, null, f.text, { filed: { origin, key: f.key } })
    for (const [from, c] of Object.entries(convos)) {
      for (const ev of c?.events ?? []) {
        if (ev.type !== 'message.received' && ev.type !== 'message.completed') continue
        const d = (ev.data ?? {}) as { text?: unknown; input?: unknown }
        scan(from, ev.seq, typeof d.text === 'string' ? d.text : typeof d.input === 'string' ? d.input : '')
      }
    }
    // What was sent elsewhere this session, before its events are here: `<receiving thread>:<text>`.
    for (const k of Object.keys(sent)) scan(k.slice(0, k.indexOf(':')), null, k.slice(k.indexOf(':') + 1))
    for (const [k, text] of Object.entries(drafts)) scan(k.startsWith('t:') ? k.slice(2) : null, null, text ?? '', { how: 'draft' })
    return [...out.values()]
  }, [convos, sessions, sent, filed, drafts, byHand])
}

// What is highlighted in a thread: passages marked or pointed at, less those the person took away,
// and whole messages pointed at. Each with everything that points there.
export type Spot = { key: string; at: number; q: string | null; refs: Ref[] }
export function useSpots(sid: string): Spot[] {
  const refs = useRefs()
  const marks = useMarks()
  return useMemo(() => {
    const out = new Map<string, Spot>()
    for (const r of refs) {
      if (r.to !== sid || r.at === null) continue
      if (r.q && marks.some((m) => m.off && same(m, sid, r.at!, r.q!))) continue
      const key = `${r.at}|${r.q ?? ''}`
      const g = out.get(key) ?? { key, at: r.at, q: r.q, refs: [] }
      g.refs.push(r)
      out.set(key, g)
    }
    return [...out.values()]
  }, [refs, marks, sid])
}

// The links between two different threads, each once.
export function useEdges(): Edge[] {
  const refs = useRefs()
  const sessions = useS((s) => s.rows.session)
  return useMemo(() => {
    const out = new Map<string, Edge>()
    for (const r of refs) {
      if (r.how === 'draft' || r.how === 'mark' || !r.from || r.from === r.to || !sessions.has(r.from)) continue
      const k = `${r.from}|${r.to}|${r.at ?? ''}|${r.q ?? ''}`
      if (!out.has(k)) out.set(k, r as Edge)
    }
    return [...out.values()]
  }, [refs, sessions])
}

// The event a drawn message is, by when it was written: what `?at=` names.
export function seqOf(events: readonly { seq: number; type: string; createdAt: string }[] | undefined, kind: string, time: string): number | null {
  const type = kind === 'user' ? 'message.received' : 'message.completed'
  return events?.find((e) => e.type === type && e.createdAt === time)?.seq ?? null
}

// A passage in what is drawn, by its words: spaces and line ends are not compared, since text
// selected across blocks reads differently from the same text in the page.
export function findPassage(root: HTMLElement, q: string): Range | null {
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => (n.parentElement?.closest('[data-msg-line], [data-msg-acts], button') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  })
  let hay = ''
  const where: [Text, number][] = []
  for (let n = walk.nextNode(); n; n = walk.nextNode()) {
    const s = n.nodeValue ?? ''
    for (let i = 0; i < s.length; i++)
      if (!/\s/.test(s[i])) {
        hay += s[i]
        where.push([n as Text, i])
      }
  }
  const bare = (t: string) => t.replace(/\s+/g, '')
  const parts = q.split('…').map(bare).filter(Boolean)
  if (!parts.length) return null
  const a = hay.indexOf(parts[0])
  if (a < 0) return null
  let b = a + parts[0].length
  if (parts.length > 1) {
    const last = parts[parts.length - 1]
    const e = hay.indexOf(last, b)
    if (e < 0) return null
    b = e + last.length
  }
  const r = document.createRange()
  r.setStart(where[a][0], where[a][1])
  r.setEnd(where[b - 1][0], where[b - 1][1] + 1)
  return r
}
