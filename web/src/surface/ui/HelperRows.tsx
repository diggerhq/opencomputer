import type { SessionRow } from '@opencomputer/sdk/computer'
import { useA, useAreas } from '../areas-hooks'
import type { Mark } from '../store/area-views'
import { ms, short } from '../store/times'
import { I } from './icons'
import { WorkMark } from './WorkMark'

// The helpers of a piece of work in focus (design 025 section 5.5), pinned
// above the box: one row per helper session that is open, or that closed since
// the person last looked at the work. A row reads as a work row does (5.2):
// a mark, the title, a line, the right edge. The line is what the helper is
// doing, else the first line of its last words; a helper that stopped and said
// BLOCKED or FAILED shows the word as its mark. The harness's own sub-agents
// are not sessions and never get a row: they fold into the conversation.

const STOP = /^\s*(BLOCKED|FAILED)\b[:.\s-]*/

const open = (s: SessionRow) => s.status === 'running' || s.status === 'starting' || s.status === 'waiting'

export interface Helper {
  session: SessionRow
  mark: Mark
  stop: 'BLOCKED' | 'FAILED' | null
  line: string
  at: number | null
}

// The helpers a work's rows hold, as the rows show them: open ones first, then newest.
export function helpersOf(sessions: Iterable<SessionRow>, workSession: string, seenAt: number | null, doing: Record<string, string>): Helper[] {
  const out: Helper[] = []
  for (const s of sessions) {
    if (s.parentSession !== workSession || s.part !== 'helper') continue
    const at = ms(s.lastActiveAt) ?? ms(s.createdAt)
    const live = open(s)
    if (!live && (seenAt === null || (at ?? 0) <= seenAt)) continue
    const last = (s.lastText ?? '').trim()
    const stopped = !live ? STOP.exec(last) : null
    const said = (stopped ? last.slice(stopped[0].length) : last).split('\n').find((l) => l.trim()) ?? ''
    out.push({
      session: s,
      mark: stopped ? 'yours' : live ? 'working' : 'finished',
      stop: stopped ? (stopped[1] as 'BLOCKED' | 'FAILED') : null,
      line: (live && doing[s.id]) || said.replace(/[*_`]/g, '') || (live ? 'Starting' : 'Finished'),
      at,
    })
  }
  return out.sort((a, b) => Number(b.mark === 'working') - Number(a.mark === 'working') || (b.at ?? 0) - (a.at ?? 0))
}

export function HelperRows({ work }: { work: string }) {
  const areas = useAreas()
  const now = useA((s) => s.now)
  const w = useA((s) => s.rows.work.get(work))
  const sessions = useA((s) => s.rows.session)
  const me = useA((s) => s.me)
  const seenAt = useA((s) => ms(s.rows.seen.get(`${me}:${work}`)?.at))
  const doing = useA((s) => s.doing)
  if (!w) return null
  const helpers = helpersOf(sessions.values(), w.sessionId, seenAt, doing)
  if (!helpers.length) return null
  return (
    <section aria-label="Helpers" className="mx-[max(1rem,calc(50%-22.5rem))] mt-1 flex-none" data-helpers>
      <ul className="bg-card max-h-[9.5rem] divide-y overflow-y-auto rounded-lg border [scrollbar-width:thin]">
        {helpers.map((h) => (
          <li key={h.session.id} data-helper={h.session.id}>
            <button
              type="button"
              className="hover:bg-row-hover focus-visible:bg-row-hover group/helper flex min-h-9 w-full items-center gap-2.5 py-1.5 pr-3 pl-3.5 text-left outline-none"
              onClick={() => areas.go({ screen: 'sessions', filter: { work }, session: h.session.id })}
            >
              <WorkMark mark={h.mark} small />
              <span className="text-strong max-w-[45%] flex-none truncate font-medium">{h.session.title ?? h.session.agentTitle ?? 'Helper'}</span>
              {h.stop && (
                <span className="text-status-pending flex-none text-[0.6875rem] font-semibold tracking-wide" data-stop={h.stop}>
                  {h.stop}
                </span>
              )}
              <span className="text-muted-foreground min-w-0 flex-1 truncate">{h.line}</span>
              <span className="text-meta text-faint flex-none tabular-nums">
                {h.mark === 'working' ? 'running' : h.at !== null ? short(h.at, now) : ''}
              </span>
              <span className="text-faint flex-none opacity-0 transition-opacity group-hover/helper:opacity-100 [&_svg]:-rotate-90" aria-hidden>
                {I.chev}
              </span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  )
}
