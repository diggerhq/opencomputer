import { useEffect, useRef, useState } from 'react'
import { AudioLines, Mic, MicOff, PhoneOff } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { cn } from '@/lib/utils'
import { useConversation, useSurface, useThread } from '../hooks'
import type { Item } from '../store/transcript'
import type { ThreadView } from '../store/views'
import { callStore, clockOf, statusOf, useCall, useNow, type Line } from './call-store'
import { LiveCall, NEEDS_KEY, ownKey, setVoiceKey, VOICE_KEY, type Tool } from './live'

// A voice call with a thread (design 035): run by CallHost above the pages, shown in the thread's side column
// and as a pill on every other page. The voice model relays: what
// the person asks goes into the thread as their message, and what the thread says comes back to be spoken.

const textOf = (i: Item) =>
  i.kind === 'user' || i.kind === 'agent' ? i.text : null
// How long what the thread says while it works waits before the call hears an account of it.
const PROGRESS_MS = 60_000

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s)

function briefing(thread: ThreadView, items: Item[]): string {
  const said = items
    .filter(
      (i) =>
        (i.kind === 'user' || i.kind === 'agent') &&
        !(i.kind === 'agent' && i.streaming),
    )
    .slice(-10)
    .map(
      (i) =>
        `${i.kind === 'user' ? 'Person' : 'Thread'}: ${clip(textOf(i) ?? '', 1200)}`,
    )
    .join('\n\n')
  const needs = thread.needs
    .map(
      (n) =>
        `- [${n.id}] ${n.what}${n.options?.length ? ` (options: ${n.options.map((o, k) => `${k}: ${o.label}`).join('; ')})` : ''}`,
    )
    .join('\n')
  return `You are the voice of a work thread called "${thread.title}". Behind you is a coding agent (the thread) that does all the work and knows the facts. You are on a voice call with the person who owns it.

Your job is to relay, briefly and naturally:
- When the person asks for something, or asks a question about the work, call send_to_thread with what they want in their words, then say in a few words that you passed it on. Do not wait silently.
- Never answer questions about the code, the project or the work from your own knowledge. If the briefing below holds the answer, you may say it; otherwise ask the thread.
- When you get a message starting with [Thread], pass it on in one or two spoken sentences: the gist, not every detail, no code or URLs read out.
- If the person wants the thread to stop, call stop_thread. If an open question below is answered aloud, call answer_need.
- Speak short sentences. It is a call, not a report.

Thread summary:
${thread.session.page?.summary ?? '(none)'}

Open questions the thread asked the person:
${needs || '(none)'}

The conversation so far (latest last):
${said || '(nothing yet)'}

Start by greeting the person in one short sentence that says where the thread is.`
}

/** Runs the window's call, whatever page is open. */
export function CallHost() {
  const c = useCall()
  return c ? (
    <Running key={c.sid} sid={c.sid} keyed={c.phase !== 'key'} />
  ) : null
}

function Running({ sid, keyed }: { sid: string; keyed: boolean }) {
  const surface = useSurface()
  const thread = useThread(sid)
  const { items, working } = useConversation(sid)
  const latest = useRef({ thread, items, working })
  useEffect(() => {
    latest.current = { thread, items, working }
  })
  // What was in the conversation when the call began: only what comes after is news to tell.
  const seen = useRef<Set<string> | null>(null)
  const seenNeeds = useRef<Set<string>>(new Set())
  const live = useRef<LiveCall | null>(null)
  const ready = !!thread

  useEffect(() => {
    callStore.patch(sid, { working })
  }, [sid, working])

  useEffect(() => {
    if (!keyed || !ready) return
    const patch = (p: Parameters<typeof callStore.patch>[1]) =>
      callStore.patch(sid, p)
    const caption = (who: Line['who'], text: string) =>
      patch(({ lines: ls }) => {
        const last = ls[ls.length - 1]
        if (who !== 'tool' && last?.who === who && !last.done)
          return {
            lines: [...ls.slice(0, -1), { who, text: last.text + text }],
          }
        return { lines: [...ls.slice(-40), { who, text }] }
      })
    const tools: Tool[] = [
      {
        name: 'send_to_thread',
        description:
          "Send the person's request or question into the thread, as their message. The thread works on it and its answer comes back to you as a [Thread] message.",
        parameters: {
          type: 'object',
          properties: {
            text: {
              type: 'string',
              description: 'What to send, in the person’s words',
            },
          },
          required: ['text'],
        },
        run: ({ text }) => {
          surface.send(sid, String(text))
          return 'Sent. The thread will answer; you will be told.'
        },
      },
      {
        name: 'thread_status',
        description:
          'Whether the thread is working now, what it last said, and its open questions.',
        run: () => {
          const { thread: t, items: its, working: w } = latest.current
          const last = [...its].reverse().find((i) => i.kind === 'agent')
          return {
            working: w,
            lastSaid: last ? clip(textOf(last) ?? '', 1500) : null,
            openQuestions: (t?.needs ?? []).map((n) => ({
              id: n.id,
              what: n.what,
              options: n.options?.map((o) => o.label) ?? null,
            })),
          }
        },
      },
      {
        name: 'stop_thread',
        description: 'Stop what the thread is doing now.',
        run: () => {
          surface.stop(sid)
          return 'Stopped.'
        },
      },
      {
        name: 'answer_need',
        description:
          'Answer an open question the thread asked, with the person’s answer.',
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'The question’s id' },
            text: { type: 'string', description: 'The answer' },
          },
          required: ['id', 'text'],
        },
        run: ({ id, text }) => {
          surface.answerNeed(String(id), { text: String(text) })
          return 'Answered.'
        },
      },
    ]
    const { thread: t, items: its } = latest.current
    if (!t) return
    seen.current = new Set(its.map((i) => i.key))
    seenNeeds.current = new Set(t.needs.map((n) => n.id))
    patch({ phase: 'connecting', why: null })
    const c = new LiveCall(briefing(t, its), tools, {
      onState: (s, w) =>
        live.current === c &&
        patch(
          w === NEEDS_KEY
            ? { phase: 'key', why: null }
            : {
                phase: s,
                why: w ?? null,
                ...(s === 'live' ? { started: Date.now() } : {}),
              },
        ),
      onCaption: caption,
      onTurnEnd: () =>
        patch(({ lines }) => ({
          lines: lines.map((l) => ({ ...l, done: true })),
        })),
      onSpeaking: (speaking) => patch({ speaking }),
      onLevel: (l) => patch(({ level }) => ({ level: level * 0.6 + l * 0.4 })),
      onTool: (name, args) =>
        caption(
          'tool',
          name === 'send_to_thread'
            ? `→ thread: ${typeof args.text === 'string' ? args.text : ''}`
            : `→ ${name.replace(/_/g, ' ')}`,
        ),
    }, (path, init) => surface.host.api.fetch(path, init))
    live.current = c
    callStore.setControls({
      setMuted: (m) => (c.setMuted(m), patch({ muted: m })),
      end: () => c.end(),
    })
    void c.start()
    return () => {
      live.current = null
      c.end()
    }
  }, [sid, keyed, ready, surface])

  // News from the thread while on the call. What it says while it works waits, and goes in as one when its
  // turn ends, so the voice gives one short account instead of breaking in at every message; a long turn gets
  // an account now and then. A question goes in at once.
  const held = useRef<string[]>([])
  const heldSince = useRef(0)
  const tellHeld = (why: string) => {
    const c = live.current
    if (!c) return
    const said = held.current.splice(0)
    heldSince.current = 0
    c.tell(
      said.length
        ? `[Thread] ${why}. What it said meanwhile, oldest first:\n${said.map((t) => `- ${t}`).join('\n')}\nGive the person one short spoken account of it, not each message.`
        : `[Thread] ${why}.`,
    )
  }
  useEffect(() => {
    const c = live.current
    if (!c || !seen.current) return
    for (const i of items) {
      if (seen.current.has(i.key)) continue
      if (i.kind === 'agent' && i.streaming) continue
      seen.current.add(i.key)
      if (i.kind === 'agent') {
        held.current.push(clip(i.text, 1500))
        heldSince.current ||= Date.now()
      }
    }
    for (const n of thread?.needs ?? []) {
      if (seenNeeds.current.has(n.id)) continue
      seenNeeds.current.add(n.id)
      if (held.current.length) tellHeld('is still working')
      c.tell(
        `[Thread] asks the person [${n.id}]: ${n.what}${n.options?.length ? ` Options: ${n.options.map((o) => o.label).join(' / ')}` : ''}`,
      )
    }
  }, [items, thread?.needs])

  const wasWorking = useRef(working)
  useEffect(() => {
    if (wasWorking.current && !working) tellHeld('finished its turn and is waiting')
    wasWorking.current = working
  }, [working])

  // A long turn: an account of what was said once a minute has passed since the first of it.
  useEffect(() => {
    if (!working) return
    const t = setInterval(() => {
      if (held.current.length && Date.now() - heldSince.current > PROGRESS_MS) tellHeld('is still working')
    }, 5000)
    return () => clearInterval(t)
  }, [working])

  return null
}

/** The call, as the called thread's side column shows it. */
/** The call, in the side column. `away`: shown on another thread than the call's, so it names that thread. */
export function CallView({ away = false }: { away?: boolean }) {
  const surface = useSurface()
  const c = useCall()
  const thread = useThread(c?.sid ?? null)
  const now = useNow(c?.phase === 'live')
  if (!c) return null
  const end = () => callStore.close()
  if (c.phase === 'key')
    return (
      <KeyForm
        onKey={(k) => {
          setVoiceKey(k)
          callStore.patch(c.sid, { phase: 'connecting' })
        }}
        onCancel={end}
      />
    )
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-call>
      <div className="flex flex-col items-center gap-3 border-b px-4 py-6">
        {away && (
          <Button variant="ghost" size="sm" className="max-w-full" onClick={() => surface.openThread(c.sid)}>
            <span className="truncate">With {thread?.title ?? 'a thread'}</span>
          </Button>
        )}
        <div
          className={cn(
            'bg-primary size-24 rounded-full transition-transform duration-150',
            c.phase !== 'live' && 'opacity-40',
          )}
          style={{
            transform: `scale(${1 + (c.speaking ? 0.08 : Math.min(c.level * 1.5, 0.15))})`,
          }}
        />
        <div className="text-muted-foreground text-meta text-center">
          <span className="text-strong">{statusOf(c)}</span>
          {c.phase === 'live' ? ` · ${clockOf(c.started, now)}` : ''}
          {c.phase === 'live' && c.working ? ' · thread is working' : ''}
        </div>
        {c.phase === 'failed' && ownKey() && (
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              localStorage.removeItem(VOICE_KEY)
              callStore.patch(c.sid, { phase: 'key' })
            }}
          >
            Use another key
          </Button>
        )}
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-4 py-3 text-sm">
        {c.lines.map((l, k) => (
          <p
            key={k}
            className={cn(
              l.who === 'you' && 'text-muted-foreground',
              l.who === 'tool' && 'text-faint text-meta font-mono',
            )}
          >
            {l.who === 'you' ? 'You: ' : ''}
            {l.text}
          </p>
        ))}
      </div>
      <div className="flex items-center justify-center gap-3 border-t p-3">
        <Button
          variant="outline"
          size="icon-lg"
          shape="pill"
          aria-label={c.muted ? 'Unmute' : 'Mute'}
          onClick={() => callStore.controls()?.setMuted(!c.muted)}
        >
          {c.muted ? <MicOff /> : <Mic />}
        </Button>
        <Button
          variant="default"
          tone="destructive"
          size="lg"
          shape="pill"
          aria-label="End call"
          onClick={end}
        >
          <PhoneOff />
          End
        </Button>
      </div>
    </div>
  )
}

/** At the top of the list, on every page but the call's own: back to its thread. */
export function CallPill({ here, className }: { here: string | null; className?: string }) {
  const surface = useSurface()
  const c = useCall()
  const thread = useThread(c?.sid ?? null)
  const now = useNow(c?.phase === 'live')
  if (!c || c.sid === here) return null
  return (
    <Button
      variant="outline"
      size="sm"
      shape="pill"
      className={cn('min-w-0', className)}
      data-call-pill
      title={`Back to the call with ${thread?.title ?? 'a thread'}`}
      onClick={() => surface.openThread(c.sid)}
    >
      <span
        className={cn(
          'bg-primary size-3 rounded-full transition-transform',
          c.phase !== 'live' && 'opacity-40',
        )}
        style={{
          transform: `scale(${1 + (c.speaking ? 0.25 : Math.min(c.level * 3, 0.4))})`,
        }}
      />
      <span className="min-w-0 flex-1 truncate text-left">{thread?.title ?? 'Call'}</span>
      <span className="text-muted-foreground tabular-nums">
        {c.phase === 'live' ? clockOf(c.started, now) : '…'}
      </span>
    </Button>
  )
}

/** The spike's Gemini key, asked for once: kept in this browser only. */
export function KeyForm({
  onKey,
  onCancel,
  action = 'Start call',
}: {
  onKey: (k: string) => void
  onCancel: () => void
  action?: string
}) {
  const [v, setV] = useState('')
  return (
    <form
      className="flex flex-col gap-3 p-4 text-sm"
      onSubmit={(e) => {
        e.preventDefault()
        if (v.trim()) onKey(v)
      }}
    >
      <p className="text-muted-foreground">
        This test reaches Gemini Live from this browser with a Gemini API key
        of yours. It is kept in this browser only.
      </p>
      <Input
        type="password"
        placeholder="Gemini API key"
        value={v}
        onChange={(e) => setV(e.target.value)}
      />
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" size="sm" disabled={!v.trim()}>
          <AudioLines />
          {action}
        </Button>
      </div>
    </form>
  )
}

/** On a call, the side column's head: the call or what the column shows otherwise, either one while the call goes on. */
export function SideTabs({ tab, other, onTab }: { tab: 'call' | 'side'; other: string; onTab: (t: 'call' | 'side') => void }) {
  const c = useCall()
  const live = c?.phase === 'live'
  const now = useNow(live)
  return (
    <ToggleGroup type="single" size="sm" spacing={0.5} aria-label="Side column" value={tab} onValueChange={(v) => v && onTab(v as 'call' | 'side')}>
      <ToggleGroupItem value="call" className="text-muted-foreground data-[state=on]:text-strong gap-1.5 px-2 font-normal data-[state=on]:font-medium">
        <AudioLines className="size-3.5" />
        Call
        {live && c && <span className="text-muted-foreground tabular-nums">{clockOf(c.started, now)}</span>}
      </ToggleGroupItem>
      <ToggleGroupItem value="side" className="text-muted-foreground data-[state=on]:text-strong px-2 font-normal data-[state=on]:font-medium">
        {other}
      </ToggleGroupItem>
    </ToggleGroup>
  )
}
