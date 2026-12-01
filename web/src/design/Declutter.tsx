import { useState } from 'react'
import { AgentMarkdown } from '@/managed-agents/AgentMarkdown'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { useS, useSurface, useThread, useTrack } from '@/surface/hooks'
import { Composer } from '@/surface/ui/Composer'
import { Conversation } from '@/surface/ui/Conversation'
import { MenuButton, type MenuItem } from '@/surface/ui/MenuButton'
import { COMPOSER } from '@/surface/ui/pane-classes'
import { ThreadRow } from '@/surface/ui/ThreadRows'
import { ConnectionPrompt } from './ConnectionPrompt'

// PROTOTYPE. Three quieter structures for a track, shown with ?layout=
// column | doc | activity. The shipping TrackPane is unchanged without it.

type Layout = 'column' | 'doc' | 'activity'

const MEASURE = 'mx-auto w-full max-w-180'

export function Declutter({ layout, tid }: { layout: Layout; tid: string }) {
  const track = useTrack(tid)
  const threadId = useS((s) => s.loc.thread)
  if (!track) return <div className="min-w-0 flex-1" />
  if (threadId && layout !== 'doc') {
    return <QuietThread tid={tid} sid={threadId} />
  }
  if (layout === 'doc') return <DocFirst tid={tid} />
  if (layout === 'activity') return <ActivityFirst tid={tid} />
  return <SingleColumn tid={tid} />
}

function TrackMenu({ tid }: { tid: string }) {
  const surface = useSurface()
  const items = (): MenuItem[] => [
    { label: 'Mark done', onSelect: () => surface.trackDone(tid) },
    ...(surface.canLink
      ? [
          {
            label: 'Copy link',
            onSelect: () => surface.copyLink({ track: tid }),
          },
        ]
      : []),
    'sep' as const,
    {
      label: 'Dissolve track',
      onSelect: () => surface.dissolve(tid),
    },
  ]
  return <MenuButton items={items} />
}

function Stand({ text }: { text: string | null }) {
  return (
    <p className="text-muted-foreground mt-1 max-w-prose text-sm leading-6">
      {text ||
        'One piece of work: a goal, a doc, and the threads that do it.'}
    </p>
  )
}

function Header({
  tid,
  name,
  stand,
}: {
  tid: string
  name: string
  stand: string | null
}) {
  return (
    <header className={cn(MEASURE, 'flex items-start gap-4 px-8 pt-8 pb-2')}>
      <div className="min-w-0 flex-1">
        <h1 className="truncate text-xl font-medium tracking-tight">{name}</h1>
        <Stand text={stand} />
      </div>
      <TrackMenu tid={tid} />
    </header>
  )
}

function goalLine(text: string) {
  const skip = new Set(['goal', 'plan'])
  return (
    text
      .split('\n')
      .map((l) => l.replace(/^#+\s*/, '').replace(/^[-*]\s*/, '').trim())
      .find((l) => l && !skip.has(l.toLowerCase())) ??
    'The goal shows up here once it is written.'
  )
}

function Goal({ tid }: { tid: string }) {
  const doc = useS((s) => s.rows.doc.get(tid))
  const [open, setOpen] = useState(false)
  const text = doc?.text ?? ''
  const line = goalLine(text)
  return (
    <section className={cn(MEASURE, 'px-8 pt-6')}>
      <div className="flex items-baseline gap-3">
        <h2 className="text-sm font-medium">Goal</h2>
        <button
          type="button"
          className="text-muted-foreground text-meta hover:text-foreground"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          {open ? 'Hide the doc' : 'Read the doc'}
        </button>
      </div>
      {open ? (
        <div className="mt-4">
          <AgentMarkdown>{text || '_Nothing written yet._'}</AgentMarkdown>
        </div>
      ) : (
        <p className="text-foreground mt-2 text-sm leading-6">{line}</p>
      )}
    </section>
  )
}

function ThreadList({ tid, quiet }: { tid: string; quiet?: boolean }) {
  const track = useTrack(tid)
  if (!track) return null
  const live = track.threads.filter((t) => !t.done)
  return (
    <section className={cn(!quiet && cn(MEASURE, 'px-8 pt-10'))}>
      {!quiet && <h2 className="text-sm font-medium">Threads</h2>}
      {live.length === 0 ? (
        <p className="text-muted-foreground mt-2 text-sm">No threads yet.</p>
      ) : (
        <div className="mt-2">
          {live.map((t) => (
            <ThreadRow key={t.id} thread={t} time />
          ))}
        </div>
      )}
    </section>
  )
}

function TrackComposer({ tid }: { tid: string }) {
  const surface = useSurface()
  const track = useTrack(tid)
  if (!track) return null
  return (
    <Composer
      draftKey={`k:${tid}`}
      placeholder="Ask this track to start a thread or update the doc"
      onSend={(text, e) =>
        surface.send(track.agentSession, text, {
          now: e.meta,
          draftKey: `k:${tid}`,
        })
      }
      className={COMPOSER}
    />
  )
}

function SingleColumn({ tid }: { tid: string }) {
  const track = useTrack(tid)!
  return (
    <div data-pane="declutter" data-layout="column" className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="min-h-0 flex-1 overflow-auto pb-6">
        <Header tid={tid} name={track.name} stand={track.stand} />
        <Goal tid={tid} />
        <ThreadList tid={tid} />
      </div>
      <TrackComposer tid={tid} />
    </div>
  )
}

function ActivityFirst({ tid }: { tid: string }) {
  const track = useTrack(tid)!
  const waiting = track.threads.filter((t) => t.mark === 'blocked').length
  const working = track.threads.filter((t) => t.mark === 'working').length
  const doc = useS((s) => s.rows.doc.get(tid))
  const goal = goalLine(doc?.text ?? '')
  return (
    <div data-pane="declutter" data-layout="activity" className="flex min-h-0 min-w-0 flex-1 flex-col">
      <header className={cn(MEASURE, 'px-8 pt-6')}>
        <div className="flex items-center gap-3">
          <h1 className="min-w-0 flex-1 truncate text-base font-medium">
            {track.name}
          </h1>
          <TrackMenu tid={tid} />
        </div>
        <p className="text-muted-foreground mt-1 text-sm leading-6">
          {[
            track.stand,
            waiting ? `${waiting} waiting on you` : null,
            working ? `${working} working` : null,
          ]
            .filter(Boolean)
            .join(' · ')}
        </p>
        {goal && goal !== track.stand && (
          <p className="mt-2 text-sm leading-6">{goal}</p>
        )}
      </header>
      <Conversation sid={track.agentSession} trackId={tid} id="declutter-activity" />
      <TrackComposer tid={tid} />
    </div>
  )
}

function DocFirst({ tid }: { tid: string }) {
  const track = useTrack(tid)!
  const doc = useS((s) => s.rows.doc.get(tid))
  return (
    <div data-pane="declutter" data-layout="doc" className="flex min-h-0 min-w-0 flex-1">
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="min-h-0 flex-1 overflow-auto">
          <Header tid={tid} name={track.name} stand={track.stand} />
          <article className={cn(MEASURE, 'px-8 py-6')}>
            <AgentMarkdown>
              {doc?.text || '_The doc shows up here once it is written._'}
            </AgentMarkdown>
          </article>
        </div>
        <TrackComposer tid={tid} />
      </div>
      <aside className="border-border hidden w-80 shrink-0 flex-col overflow-y-auto border-l px-2 py-6 lg:flex">
        <h2 className="text-muted-foreground px-2 text-sm font-medium">
          Threads
        </h2>
        <ThreadList tid={tid} quiet />
      </aside>
    </div>
  )
}

function QuietThread({ tid, sid }: { tid: string; sid: string }) {
  const surface = useSurface()
  const track = useTrack(tid)
  const thread = useThread(sid)
  const prompt =
    new URLSearchParams(location.search).get('prompt') === 'connection'
  if (!thread || !track) return <div className="min-w-0 flex-1" />
  const working =
    thread.session.status === 'running' || thread.session.status === 'starting'
  return (
    <div data-pane="declutter" data-layout="thread" className="flex min-h-0 min-w-0 flex-1 flex-col">
      <header className={cn(MEASURE, 'px-8 pt-6')}>
        <button
          type="button"
          className="text-muted-foreground hover:text-foreground text-sm"
          onClick={() => surface.openTrack(tid)}
        >
          {track.name}
        </button>
        <div className="mt-1 flex items-center gap-3">
          <h1 className="min-w-0 flex-1 truncate text-xl font-medium tracking-tight">
            {thread.title}
          </h1>
          {working && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => surface.stop(sid)}
            >
              Stop
            </Button>
          )}
        </div>
        {(thread.waiting || thread.done) && (
          <p className="text-muted-foreground mt-1 text-sm">
            {thread.done ? (thread.outcome ?? 'Done') : thread.waiting}
          </p>
        )}
      </header>
      {prompt && (
        <div className="px-0 pt-4">
          <ConnectionPrompt />
        </div>
      )}
      <Conversation sid={sid} id="declutter-thread" />
      <Composer
        draftKey={`t:${sid}`}
        placeholder={
          working
            ? 'Reply. The agent reads it at its next step.'
            : 'Reply in this thread'
        }
        onSend={(text, e) =>
          surface.send(sid, text, { now: e.meta, draftKey: `t:${sid}` })
        }
        className={COMPOSER}
      />
    </div>
  )
}
