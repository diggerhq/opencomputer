import { lazy, Suspense, useMemo, useState } from 'react'
import type { DocRow, ProposalRow } from '@opencomputer/sdk/computer'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { AgentMarkdown } from '@/managed-agents/AgentMarkdown'
import { useS, useSurface } from '../hooks'
import { docChange, editLabel, editsFor } from '../store/doc-change'
import type { ThreadView } from '../store/views'
import { DocChangeView } from './DocChangeView'
import { I } from './icons'
import { ACTS, BLOCK, MEASURE } from './pane-classes'
import { ProposalButtons } from './ProposalButtons'

const DocEditor = lazy(() =>
  import('./DocEditor').then((m) => ({ default: m.DocEditor })),
)

// A thing's Doc (S4, design 026 6.3): its goal in writing, kept on the top-level
// thread, editable, merged with the agent's writes on save.

const NOTES = cn('flex-1 overflow-auto pb-6 leading-relaxed', MEASURE)

function Offered({
  p,
  doc,
  bot,
}: {
  p: ProposalRow
  doc: DocRow | undefined
  bot: boolean
}) {
  const change = useMemo(() => docChange(p, doc), [p, doc])
  return (
    <div className={cn(BLOCK, 'my-1 mb-4')}>
      {editLabel(bot)}
      <DocChangeView change={change} />
      <div className={ACTS}>
        <ProposalButtons p={p} accept={!change.stale && !change.large} />
      </div>
    </div>
  )
}

export function DocView({ thread }: { thread: ThreadView }) {
  const surface = useSurface()
  const sid = thread.id
  const key = `d:${sid}`
  const doc = useS((s) => s.rows.doc.get(sid))
  const draft = useS((s) => s.drafts[key])
  // Unsaved text found here means the editor was left open.
  const [editing, setEditing] = useState(draft !== undefined)
  // The Doc the edit started from: a save over a newer one is merged with it.
  const [base, setBase] = useState({
    rev: doc?.rev ?? 0,
    text: doc?.text ?? '',
  })
  const me = useS((s) => s.me)

  const proposals = editsFor(thread, me).map((p) => (
    <Offered key={p.id} p={p} doc={doc} bot={!!thread.bot} />
  ))

  if (!doc)
    return (
      <div className={NOTES}>
        <p className="text-muted-foreground text-meta pt-4">
          The Doc is this thing&apos;s goal, in writing. It shows up here once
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
    surface.saveDoc(sid, text, base).then(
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
    thread.title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || 'doc'
  }.md`

  return (
    <div className={cn(NOTES, editing && 'flex flex-col overflow-hidden pb-4')}>
      <div className="bg-background sticky top-0 z-1 flex max-w-180 items-center gap-1.5 pt-2.5 pb-2 select-none">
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
          <Button size="xs" variant="outline" onClick={() => start(doc)}>
            Edit
          </Button>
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
