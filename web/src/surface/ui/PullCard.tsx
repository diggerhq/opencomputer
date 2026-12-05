import { useState } from 'react'
import type { ResultRow } from '@opencomputer/sdk/computer'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { useS, useSurface, useThread } from '../hooks'
import { pullNumber, refusalOf } from '../store/pulls'
import { I } from './icons'
import { MergeButton } from './MergeButton'
import { Mk } from './Mark'
import { pullState, resultTitle } from './result-text'
import { PathText, Pm } from './Review'
import { filesWord, nf, placeOf, useChange } from './review-data'
import { Rich } from './Rich'

// A pull request's card in its track's side pane (work 155): where it stands,
// the thread that made it, its checks, the agent's summary and its files.
// Review opens the whole review over the page; a file opens the full diff at
// that file. Loaded with the review's code, as it reads the same diff.

// The files listed before "more".
const FEW = 12

const LABEL = 'text-muted-foreground text-meta mt-4 mb-1.5 font-medium'
const KV = 'text-muted-foreground text-meta w-18 flex-none'

// GitHub's word for the last check suite on the head, as the card says it.
const CHECKS: Record<string, string> = {
  success: 'passed',
  neutral: 'passed',
  skipped: 'skipped',
  failure: 'failed',
  timed_out: 'timed out',
  cancelled: 'cancelled',
  action_required: 'need action',
  startup_failure: 'failed to start',
  stale: 'stale',
}
const FAILED = new Set([
  'failure',
  'timed_out',
  'startup_failure',
  'action_required',
])

export default function PullCard({ result }: { result: ResultRow }) {
  const surface = useSurface()
  const thread = useThread(result.sessionId)
  const why = useS((s) => refusalOf(result, s.unmerged))
  const h = useChange(result.id)
  const [all, setAll] = useState(false)
  const n = pullNumber(result)
  const state = pullState(result, why !== null) ?? 'open'
  const branch =
    typeof result.meta?.branch === 'string' ? result.meta.branch : null
  const checks = result.pull?.checks
  const files = h.diff?.files ?? []
  const shown = all ? files : files.slice(0, FEW)
  const parts = h.review?.parts ?? []

  const review = (file?: string) => {
    if (file) {
      placeOf(result.id).file = file
      surface.setReviewMode('full')
    }
    surface.openReview(result)
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-pull={result.id}>
      <div className="flex-1 overflow-auto px-4 pt-3 pb-4">
        <h2 className="leading-5 font-semibold select-text">
          {resultTitle(result)}
        </h2>
        <p className="text-muted-foreground text-meta mt-1 flex min-w-0 items-center gap-1.5">
          <span
            className={cn(
              'inline-flex flex-none items-center gap-1',
              why && 'text-status-pending',
            )}
          >
            {I.pr}
            {why ? `not merged: ${why}` : state}
          </span>
          {(n || branch) && (
            <span className="text-faint min-w-0 truncate font-mono text-xs">
              {[n && `#${n}`, branch].filter(Boolean).join(' · ')}
            </span>
          )}
        </p>

        <div className="mt-3 flex flex-col gap-1.5">
          {thread && (
            <div className="flex min-w-0 items-center gap-2">
              <span className={KV}>Thread</span>
              <button
                type="button"
                className="hover:text-foreground text-meta flex min-w-0 items-center gap-1.5 text-left underline-offset-2 outline-none hover:underline focus-visible:underline"
                onClick={() => surface.openDetails(thread.id)}
              >
                <span className="flex w-3 flex-none justify-center">
                  {thread.done ? I.check : <Mk mark={thread.mark} small />}
                </span>
                <span className="truncate">{thread.title}</span>
              </button>
            </div>
          )}
          <div className="flex items-center gap-2">
            <span className={KV}>Changes</span>
            <span className="text-meta tabular-nums">
              {h.diff ? (
                <>
                  <Pm add={h.diff.add} del={h.diff.del} d="ml-1" /> in{' '}
                  {filesWord(files.length)}
                </>
              ) : h.failed ? (
                <span className="text-muted-foreground">not fetched</span>
              ) : (
                <span className="text-faint">…</span>
              )}
            </span>
          </div>
          <div className="flex items-center gap-2">
            <span className={KV}>Checks</span>
            <span
              className={cn(
                'text-meta',
                typeof checks !== 'string'
                  ? 'text-muted-foreground'
                  : FAILED.has(checks)
                    ? 'text-status-error'
                    : 'text-status-running',
              )}
            >
              {typeof checks === 'string'
                ? (CHECKS[checks] ?? checks.replace(/_/g, ' '))
                : 'none reported'}
            </span>
          </div>
        </div>

        {parts.length > 0 && (
          <>
            <div className={LABEL}>Summary</div>
            <ul className="text-meta flex list-disc flex-col gap-1.5 pl-4.5 leading-normal">
              {parts.map((p, i) => (
                <li key={i}>
                  <span className="font-medium">{p.title}</span>
                  {p.claim && (
                    <span className="text-muted-foreground">
                      {' '}
                      <Rich text={p.claim} />
                    </span>
                  )}
                </li>
              ))}
            </ul>
          </>
        )}

        {files.length > 0 && (
          <>
            <div className={LABEL}>Files</div>
            <div className="ring-border overflow-clip rounded-lg ring-1">
              {shown.map((f) => (
                <button
                  key={f.path}
                  type="button"
                  className="hover:bg-accent focus-visible:bg-accent border-border/60 text-muted-foreground flex w-full gap-2.5 border-b px-3 py-1.5 text-left font-mono text-xs tabular-nums outline-none last:border-b-0"
                  title="Open in the full diff"
                  onClick={() => review(f.path)}
                >
                  <PathText path={f.path} />
                  {f.tag && (
                    <span className="text-faint flex-none">{f.tag}</span>
                  )}
                  <Pm add={f.add} del={f.del} a="ml-auto" />
                </button>
              ))}
              {files.length > shown.length && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="text-muted-foreground text-meta w-full justify-start gap-2 rounded-none px-3 font-normal [&_svg]:-rotate-90"
                  onClick={() => setAll(true)}
                >
                  {I.chev}
                  Show {nf(files.length - shown.length)} more
                </Button>
              )}
            </div>
          </>
        )}
      </div>
      <div className="flex flex-none flex-wrap items-center gap-2 border-t px-4 py-2.5">
        <Button size="sm" className="text-meta" onClick={() => review()}>
          Review
        </Button>
        <MergeButton
          result={result}
          variant="outline"
          size="sm"
          className="text-meta"
        />
        {/^https?:\/\//.test(result.ref) && (
          <Button
            variant="ghost"
            size="sm"
            className="text-muted-foreground text-meta ml-auto"
            onClick={() => surface.openExternal(result.ref)}
          >
            Open on GitHub
          </Button>
        )}
      </div>
    </div>
  )
}
