import { useS } from '../hooks'
import type { NeedRow } from '@opencomputer/sdk/computer'
import { nameOf } from '../store/views'
import { Rich } from './Rich'

// What a question asks. A published bot's (`proposal`) holds names that others chose, a connector's and its
// server's tools', so it is drawn as plain text, and every tool a yes gives is listed.
export function NeedAsk({ need }: { need: NeedRow }) {
  const bot = useS((s) => s.rows.session.get(need.sessionId))
  const p = need.proposal
  if (!p) return <Rich text={need.what} />
  if (!p.tools || !bot) return <>{need.what}</>
  const n = p.tools.length
  return (
    <>
      Let {nameOf(bot)} use {p.label}?
      <span className="text-muted-foreground text-meta mt-1.5 block font-normal">
        {p.toolsLeftOut ? `With the first ${n} of the ${n + p.toolsLeftOut} tools you approved` : `With ${n === 1 ? 'this tool' : `these ${n} tools`}`}
      </span>
      <ul aria-label="Tools" className="mt-1 flex max-h-[30dvh] flex-wrap gap-1 overflow-y-auto overscroll-contain">
        {p.tools.map((t) => (
          <li key={t.name} className="bg-muted text-meta max-w-full rounded-sm px-1.5 py-0.5 font-normal break-all">
            {t.name}
          </li>
        ))}
      </ul>
    </>
  )
}
