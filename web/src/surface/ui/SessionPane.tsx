import { useEffect, useMemo, useRef, useState } from 'react'
import { memoryStorage } from '@opencomputer/sdk/computer'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { useA, useAreas } from '../areas-hooks'
import { SurfaceContext } from '../hooks'
import { sessionTitle, stateOf } from '../store/session-lines'
import { createSurface, type Surface } from '../store/surface-store'
import { I } from './icons'
import { MenuButton, type MenuItem } from './MenuButton'
import { HD } from './pane-classes'
import { SessionStateCell } from './SessionMark'
import { Tip } from './Tip'
import { useConfirm } from './use-confirm'
import { SessionView } from './SessionView'

// The session open beside the in-depth view's table (design 025 section 5.6):
// today's conversation component, unchanged, with its composer steering the
// session, under a header of the view's own: the session's state, what it
// belongs to, and its menu. The conversation reads through a surface store
// of its own, over the source's `conversations()`, made once for the pane.

export function SessionPane({ sid, area, onClose, back }: { sid: string; area: string | null; onClose: () => void; back?: boolean }) {
  const areas = useAreas()
  const [surface, setSurface] = useState<Surface | null>(null)
  useEffect(() => {
    const c = areas.source.conversations?.()
    if (!c) return
    const s = createSurface({ host: c.host, storage: memoryStorage(), visible: () => true })
    // The surface is an external system made here and closed in the cleanup.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setSurface(s)
    return () => {
      s.close()
      c.close()
    }
  }, [areas])

  if (!areas.source.conversations)
    return (
      <div className="flex min-w-0 flex-1 flex-col">
        <PaneHeader sid={sid} area={area} onClose={onClose} back={back} />
        <p className="text-muted-foreground m-auto">This source shows no transcripts.</p>
      </div>
    )
  if (!surface) return <div className="min-w-0 flex-1" />
  return (
    <SurfaceContext.Provider value={surface}>
      <div className="flex min-w-0 flex-1 [&>[data-pane=thread]]:flex-1" data-slot="session-pane">
        <SessionView key={sid} sid={sid} header={<PaneHeader sid={sid} area={area} onClose={onClose} back={back} />} lines={{ of: 'session', session: sid }} />
      </div>
    </SurfaceContext.Provider>
  )
}

function PaneHeader({ sid, area, onClose, back }: { sid: string; area: string | null; onClose: () => void; back?: boolean }) {
  const areas = useAreas()
  const rows = useA((s) => s.rows)
  const now = useA((s) => s.now)
  const s = rows.session.get(sid)
  const [renaming, setRenaming] = useState(false)
  const [ask, dialog] = useConfirm()
  const title = useMemo(() => (s ? sessionTitle(rows, s) : sid), [rows, s, sid])
  if (!s)
    return (
      <header className={HD}>
        <span className="text-muted-foreground flex-1">This session is gone.</span>
        <CloseButton onClose={onClose} back={back} />
      </header>
    )
  const state = stateOf(s, now, [...rows.ask.values()].some((a) => a.state === 'open' && a.sessionId === sid))
  const live = s.status === 'running' || s.status === 'starting'
  const work = s.workId ? rows.work.get(s.workId) : undefined
  const part = s.part === 'helper' ? 'helper' : s.part === 'area' ? 'area' : s.part === 'work' ? 'work' : null
  const slack = s.origin.slack?.url
  const mode = s.access?.mode ?? 'owner'

  const items = (): MenuItem[] => [
    ...(live ? [{ label: 'Stop', onSelect: () => areas.sessionAct('session.stop', { session: sid }, 'It could not be stopped') }] : []),
    { label: 'Rename', onSelect: () => setRenaming(true) },
    {
      label: 'Copy link',
      onSelect: () => {
        void navigator.clipboard?.writeText(window.location.href).catch(() => {})
        areas.notify('Link copied')
      },
    },
    ...(slack ? [{ label: 'Open in Slack', onSelect: () => window.open(slack, '_blank', 'noopener') }] : []),
    'sep',
    {
      label: 'Device',
      items: [
        { label: `Runs on ${s.machine || 'its own computer'}`, onSelect: () => areas.notify(`${title} runs on ${s.machine || 'its own computer'}`) },
        { label: `Model: ${s.settings.model ?? 'default'}`, onSelect: () => {} },
      ],
    },
    {
      label: 'Who may write',
      items: [
        { label: `${mode === 'owner' ? '✓ ' : ''}Only you`, onSelect: () => areas.sessionAct('session.access', { session: sid, mode: 'owner' }, 'Who may write was not changed') },
        { label: `${mode !== 'owner' ? '✓ ' : ''}Everyone in the org`, onSelect: () => areas.sessionAct('session.access', { session: sid, mode: 'org' }, 'Who may write was not changed') },
      ],
    },
    ...(work
      ? [{ label: 'Open its work', onSelect: () => areas.go({ screen: 'focus', work: work.id }) }]
      : area
        ? [{ label: 'Open its area', onSelect: () => areas.go({ screen: 'area', area }) }]
        : []),
    ...(s.part === 'helper'
      ? [
          'sep' as const,
          {
            label: 'Delete',
            danger: true,
            onSelect: () =>
              ask({
                title: `Delete ${title}?`,
                description: 'The helper and its transcript are removed. Its work keeps what it delivered.',
                confirmLabel: 'Delete',
                destructive: true,
                onConfirm: () => {
                  onClose()
                  areas.sessionAct('session.delete', { session: sid }, 'It could not be deleted')
                },
              }),
          },
        ]
      : []),
  ]

  return (
    <header className={cn(HD, 'gap-2.5 pl-3')} data-slot="session-pane-header">
      {back && (
        <Button variant="ghost" size="icon-sm" className="text-muted-foreground -ml-1" aria-label="Back to the table" onClick={onClose}>
          {I.back}
        </Button>
      )}
      <SessionStateCell state={state} />
      <span className="text-border">│</span>
      {renaming ? (
        <Rename
          title={s.title || title}
          onDone={(t) => {
            setRenaming(false)
            if (t && t !== s.title) areas.sessionAct('session.rename', { session: sid, title: t }, 'It could not be renamed')
          }}
        />
      ) : (
        <h2 className="text-strong min-w-0 truncate font-semibold" title={title}>
          {title}
        </h2>
      )}
      {part && <span className="text-faint flex-none font-mono text-[11px] tracking-tight max-[900px]:hidden">{part}</span>}
      <span className="text-faint flex-none font-mono text-[11px] tracking-tight max-[1100px]:hidden">{sid}</span>
      <span className="flex-1" />
      {live && (
        <Tip label="Stop this session">
          <Button
            variant="ghost"
            size="icon-sm"
            className="text-muted-foreground"
            aria-label="Stop"
            onClick={() => areas.sessionAct('session.stop', { session: sid }, 'It could not be stopped')}
          >
            {I.stop}
          </Button>
        </Tip>
      )}
      <MenuButton items={items} label="Session menu" />
      {!back && <CloseButton onClose={onClose} />}
      {dialog}
    </header>
  )
}

function CloseButton({ onClose, back }: { onClose: () => void; back?: boolean }) {
  if (back) return null
  return (
    <Tip label="Close · Esc">
      <Button variant="ghost" size="icon-sm" className="text-muted-foreground" aria-label="Close the session" onClick={onClose}>
        {I.x}
      </Button>
    </Tip>
  )
}

function Rename({ title, onDone }: { title: string; onDone: (t: string | null) => void }) {
  const ref = useRef<HTMLInputElement>(null)
  useEffect(() => ref.current?.select(), [])
  return (
    <input
      ref={ref}
      defaultValue={title}
      aria-label="The session's name"
      className="border-input bg-background text-strong h-7 min-w-0 flex-1 rounded-md border px-2 font-semibold outline-none focus-visible:ring-2"
      onKeyDown={(e) => {
        if (e.key === 'Enter') onDone(e.currentTarget.value.trim() || null)
        if (e.key === 'Escape') {
          e.stopPropagation()
          onDone(null)
        }
      }}
      onBlur={(e) => onDone(e.currentTarget.value.trim() || null)}
    />
  )
}
