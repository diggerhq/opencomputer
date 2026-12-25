import { useMemo, type ReactElement } from 'react'
import { useS, useSurface, useThread } from '../hooks'
import { I } from './icons'
import { Mk } from './Mark'

// PROTOTYPE (work 194): a thread's address in a message is a link between two threads. It is drawn
// as the thread's name as it is now, with its state; the links of a thread, both ways, are read
// from the messages. Nothing is stored: the address in the text is the link.

export type Edge = { from: string; to: string; at: number | null; text: string }

// An app thread address, whatever its origin: `/t/<thread>?at=<event>`.
export function threadRef(href: string | undefined): { id: string; at: number | null } | null {
  const m = /\/t\/(cs_[a-z0-9]+)(\?[^\s)#]*)?/.exec(href ?? '')
  if (!m) return null
  const at = /[?&]at=(\d+)/.exec(m[2] ?? '')
  return { id: m[1], at: at ? Number(at[1]) : null }
}

export function ThreadLink({ id, at, plain }: { id: string; at: number | null; plain?: ReactElement }) {
  const surface = useSurface()
  const t = useThread(id)
  if (!t) return plain ?? null
  return (
    <a
      href={surface.linkOf({ thread: id, at }) ?? '#'}
      data-thread-link={id}
      className="decoration-foreground/30 hover:decoration-foreground cursor-pointer underline underline-offset-[3px]"
      onClick={(e) => {
        if (e.metaKey || e.ctrlKey) return
        e.preventDefault()
        surface.openThread(id, { at, call: null })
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
const SEED: Edge[] = [
  { from: 'cs_zt3hr4eb8m5m5zp7', to: 'cs_3pvsmyj1wb15ymvy', at: null, text: 'Three threads are on it: Draft the billing page layout, Wire the billing API to Stripe and Send invoices by e-mail.' },
  { from: 'cs_zt3hr4eb8m5m5zp7', to: 'cs_3spt93q49avhm70y', at: null, text: 'Three threads are on it: Draft the billing page layout, Wire the billing API to Stripe and Send invoices by e-mail.' },
  { from: 'cs_zt3hr4eb8m5m5zp7', to: 'cs_demo0invoices0', at: null, text: 'Three threads are on it: Draft the billing page layout, Wire the billing API to Stripe and Send invoices by e-mail.' },
  { from: 'cs_demo0invoices0', to: 'cs_3pvsmyj1wb15ymvy', at: 6, text: 'The page each e-mail links to is in Draft the billing page layout.' },
]

const MD = /\[([^\]]*)\]\(([^)\s]*)\)/g

// Every link between threads the client can see: the seeded ones and those in loaded messages.
export function useEdges(): Edge[] {
  const convos = useS((s) => s.convos)
  const sessions = useS((s) => s.rows.session)
  const sent = useS((s) => s.sentFrom)
  return useMemo(() => {
    const out = new Map<string, Edge>()
    const put = (e: Edge) => {
      if (e.from === e.to || !sessions.has(e.from) || !sessions.has(e.to)) return
      const k = `${e.from}|${e.to}|${e.at ?? ''}`
      if (!out.has(k)) out.set(k, e)
    }
    SEED.forEach(put)
    const scan = (from: string, text: string) => {
      if (!text.includes('/t/cs_')) return
      for (const line of text.split('\n')) {
        for (const m of line.matchAll(MD)) {
          const ref = threadRef(m[2])
          if (!ref) continue
          const said = line
            .replace(MD, (_, label: string, href: string) => sessions.get(threadRef(href)?.id ?? '')?.title || label)
            .replace(/^[>\s]+/, '')
          put({ from, to: ref.id, at: ref.at, text: said.length > 140 ? `${said.slice(0, 139)}…` : said })
        }
      }
    }
    for (const [from, c] of Object.entries(convos)) {
      for (const ev of c?.events ?? []) {
        if (ev.type !== 'message.received' && ev.type !== 'message.completed') continue
        const d = (ev.data ?? {}) as { text?: unknown; input?: unknown }
        scan(from, typeof d.text === 'string' ? d.text : typeof d.input === 'string' ? d.input : '')
      }
    }
    // What was sent elsewhere this session, before its events are here: `<receiving thread>:<text>`.
    for (const k of Object.keys(sent)) scan(k.slice(0, k.indexOf(':')), k.slice(k.indexOf(':') + 1))
    return [...out.values()]
  }, [convos, sessions, sent])
}

// The event a drawn message is, by when it was written: what `?at=` names.
export function seqOf(events: readonly { seq: number; type: string; createdAt: string }[] | undefined, kind: string, time: string): number | null {
  const type = kind === 'user' ? 'message.received' : 'message.completed'
  return events?.find((e) => e.type === type && e.createdAt === time)?.seq ?? null
}
