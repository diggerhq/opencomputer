import { lazy, Suspense, useState } from 'react'
import type { DocRow } from '@opencomputer/sdk/computer'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { AgentMarkdown } from '@/managed-agents/AgentMarkdown'
import { useS, useSurface } from '../hooks'
import type { TrackView } from '../store/views'
import { I } from './icons'
import { ACTS, BLOCK, MEASURE } from './pane-classes'
import { ProposalButtons } from './ProposalButtons'
import { Rich } from './Rich'

const DocEditor = lazy(() =>
  import('./DocEditor').then((m) => ({ default: m.DocEditor })),
)

// The track's Doc (S4): its goal in writing, editable, merged with the agent's
// writes on save.

const NOTES = cn('flex-1 overflow-auto pb-6 leading-relaxed', MEASURE)

export function TrackDoc({ track }: { track: TrackView }) {
  const surface = useSurface()
  const tid = track.id
  const key = `d:${tid}`
  const doc = useS((s) => s.rows.doc.get(tid))
  const draft = useS((s) => s.drafts[key])
  const beside = useS((s) => s.loc.thread !== null)
  const layout = useS((s) => s.layout[tid] ?? 'L1')
  // Unsaved text found here means the editor was left open.
  const [editing, setEditing] = useState(draft !== undefined)
  // The Doc the edit started from: a save over a newer one is merged with it.
  const [base, setBase] = useState({
    rev: doc?.rev ?? 0,
    text: doc?.text ?? '',
  })
  const edits = track.proposals.filter((p) => p.type === 'edit')

  const proposals = edits.map((p) => (
    <div key={p.id} className={cn(BLOCK, 'my-1 mb-4')}>
      <Rich text={p.what ?? 'A change to the Doc'} />
      {typeof p.args?.text === 'string' && (
        <pre className="bg-muted mt-2 overflow-auto rounded-md border px-3 py-2 font-mono text-xs whitespace-pre-wrap">
          {p.args.text}
        </pre>
      )}
      <div className={ACTS}>
        <ProposalButtons p={p} />
      </div>
    </div>
  ))

  if (!doc)
    return (
      <div className={NOTES}>
        <p className="text-muted-foreground text-meta pt-4">
          The doc is this track&apos;s goal, in writing. It shows up here once
          it&apos;s written.
        </p>
        {proposals}
      </div>
    )

  const text = draft ?? doc.text
  const start = (d: DocRow) => {
    setBase({ rev: d.rev, text: d.text })
    setEditing(true)
  }
  const close = () => {
    surface.setDraft(key, '')
    setEditing(false)
  }
  // The agent wrote to the Doc since the edit began: the save merges.
  const moved = doc.rev !== base.rev
  const save = () => {
    if (text === base.text) return close()
    // Shown at once; the editor comes back only if the save fails.
    setEditing(false)
    surface.saveDoc(tid, text, base).then(
      () => {
        if (surface.get().drafts[key] === text) surface.setDraft(key, '')
      },
      () => {
        if (surface.get().drafts[key] === undefined) surface.setDraft(key, text)
        setEditing(true)
      },
    )
  }
  const file = `${
    track.name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || 'doc'
  }.md`

  return (
    <div className={cn(NOTES, editing && 'flex flex-col overflow-hidden pb-4')}>
      <div className="bg-background sticky top-0 z-[1] flex max-w-180 items-center gap-1.5 pt-2.5 pb-2 select-none">
        <span className="text-muted-foreground flex min-w-0 flex-1 items-center gap-1.5 truncate font-mono text-xs">
          {I.doc}
          {file}
        </span>
        {editing ? (
          <>
            <Button size="xs" variant="outline" onClick={close}>
              Cancel
            </Button>
            <Button size="xs" onClick={save}>
              Save
            </Button>
          </>
        ) : (
          <>
            {beside && (
              <Button
                size="xs"
                variant="outline"
                onClick={() =>
                  surface.setLayout(tid, layout === 'L2' ? 'L1' : 'L2')
                }
              >
                {layout === 'L2' ? 'Narrow' : 'Read wide'}
              </Button>
            )}
            <Button size="xs" variant="outline" onClick={() => start(doc)}>
              Edit
            </Button>
          </>
        )}
      </div>
      {editing ? (
        <>
          {moved && (
            <p className="text-muted-foreground text-meta mb-2 max-w-180">
              The agent changed the Doc while you were editing. Saving keeps
              both; where you both changed the same lines, yours are kept.
            </p>
          )}
          <Suspense fallback={null}>
            <DocEditor
              value={text}
              onChange={(v) => surface.setDraft(key, v)}
              onSave={save}
            />
          </Suspense>
        </>
      ) : (
        <>
          {proposals}
          <div className="max-w-180">
            <AgentMarkdown>{doc.text}</AgentMarkdown>
          </div>
        </>
      )}
    </div>
  )
}
