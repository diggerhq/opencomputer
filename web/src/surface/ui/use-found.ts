import { useEffect, useMemo, useState } from 'react'
import type { ResultRow } from '@opencomputer/sdk/computer'
import { useList, useS, useSurface } from '../hooks'
import { openTops, type Mark, type ThreadView } from '../store/views'
import { rank, wordsOf } from './find-text'
import { pullRef, resultTitle } from './result-text'

// Work 193: what search finds. Threads by name, former names included, and what threads made, by title
// or number. The list's own threads show at once; the server's come a moment later, among them.

export interface ThreadHit {
  kind: 'thread'
  id: string
  name: string
  mark: Mark
  // The top-level thread it is under.
  within?: string
  at?: string
}
export interface MadeHit {
  kind: 'made'
  id: string
  result: ResultRow
  thread: string
}
export type Hit = ThreadHit | MadeHit

export interface Found {
  words: string[]
  threads: ThreadHit[]
  made: MadeHit[]
  // The server has answered these words, or could not (`unsearched`): nothing more comes.
  settled: boolean
  unsearched: boolean
}

const THREADS = 8
const MADE = 5
const NONE = { q: '', threads: [] as ThreadHit[], made: [] as MadeHit[], failed: false }

export function useFound(text: string): Found {
  const surface = useSurface()
  const list = useList()
  const rows = useS((s) => s.rows)
  const q = text.trim()
  const [reply, setReply] = useState(NONE)

  useEffect(() => {
    if (q.length < 2) return
    // A reply to an older query never replaces a newer one.
    let live = true
    const t = setTimeout(() => {
      surface.search(q).then(
        (found) => {
          if (!live) return
          const all = surface.get().rows.session
          const title = (sid: string) => all.get(sid)?.title || 'New thread'
          const top = (sid: string) => {
            let t = all.get(sid)
            while (t?.parentSession && all.get(t.parentSession)) t = all.get(t.parentSession)
            return t && t.id !== sid ? (t.title ?? undefined) : undefined
          }
          const threads: ThreadHit[] = []
          const made: MadeHit[] = []
          for (const x of found) {
            if (x.kind === 'session' && x.role !== 'track')
              threads.push({ kind: 'thread', id: x.id, name: x.title || 'New thread', mark: null, within: top(x.id), at: x.lastActiveAt })
            // A track found on an older server: the thread it became, if this page holds it.
            else if (x.kind === 'track') {
              for (const t of all.values())
                if (t.wasTrack === x.id) threads.push({ kind: 'thread', id: t.id, name: t.title || x.name || 'New thread', mark: null, within: top(t.id), at: t.lastActiveAt })
            } else if (x.kind === 'result') made.push({ kind: 'made', id: x.id, result: x, thread: title(x.sessionId) })
          }
          setReply({ q, threads, made, failed: false })
        },
        () => live && setReply({ ...NONE, q, failed: true }),
      )
    }, 200)
    return () => {
      live = false
      clearTimeout(t)
    }
  }, [surface, q])

  return useMemo(() => {
    const words = wordsOf(q)
    const own: ThreadHit[] = []
    const add = (t: ThreadView, within?: string) => {
      if (rank(words, t.title) !== null) own.push({ kind: 'thread', id: t.id, name: t.title, mark: t.mark, within, at: t.session.lastActiveAt })
      for (const k of surface.under(t.id).open) add(k, within ?? t.title)
    }
    if (words.length) for (const t of [...openTops(list), ...list.earlier, ...list.done]) add(t)
    own.sort((a, b) => (b.at ?? '').localeCompare(a.at ?? ''))
    const answered = reply.q === q
    const kept = q.length < 2 ? NONE : reply
    // The server found it by something the row does not show, a former name; a reply to other words
    // stays while the next is read, less what no longer matches.
    const by = (name: string, also?: string) => rank(words, name, also) ?? (answered ? 4 : null)
    const seen = new Set<string>()
    const threads = [...own, ...kept.threads]
      .flatMap((h) => {
        const r = by(h.name)
        if (r === null || seen.has(h.id)) return []
        seen.add(h.id)
        return [{ h, r }]
      })
      // Among equals the list's own stay first, so what is on screen does not move when the reply comes.
      .sort((a, b) => a.r - b.r)
      .slice(0, THREADS)
      .map((x) => x.h)
    return {
      words,
      threads,
      made: kept.made.filter((h) => by(resultTitle(h.result), `${pullRef(h.result) ?? ''} ${h.result.ref}`) !== null).slice(0, MADE),
      settled: q.length < 2 || answered,
      unsearched: q.length >= 2 && answered && reply.failed,
    }
    // `rows` moves whenever a thread does.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [surface, list, rows, q, reply])
}
