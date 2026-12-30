import { useEffect, useRef, useState } from 'react'
import { AudioLines, Mic, MicOff, PhoneOff } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'
import { useConversation, useSurface } from '../hooks'
import type { Item } from '../store/transcript'
import type { ThreadView } from '../store/views'
import { LiveCall, setVoiceKey, VOICE_KEY, voiceKey, type Tool } from './live'

// A voice call with a thread (design 035), docked at the right of the window. The voice model relays: what
// the person asks goes into the thread as their message, and what the thread says comes back to be spoken.

const textOf = (i: Item) =>
  i.kind === 'user' || i.kind === 'agent' ? i.text : null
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

export function CallPanel({
  thread,
  onClose,
}: {
  thread: ThreadView
  onClose: () => void
}) {
  const surface = useSurface()
  const sid = thread.id
  const { items, working } = useConversation(sid)
  const [key, setKey] = useState(voiceKey())
  const [state, setState] = useState<
    'connecting' | 'live' | 'ended' | 'failed'
  >('connecting')
  const [why, setWhy] = useState<string | null>(null)
  const [lines, setLines] = useState<
    { who: 'you' | 'voice' | 'tool'; text: string; done?: boolean }[]
  >([])
  const [speaking, setSpeaking] = useState(false)
  const [level, setLevel] = useState(0)
  const [muted, setMuted] = useState(false)
  const [started, setStarted] = useState(() => Date.now())
  const [now, setNow] = useState(() => Date.now())
  const call = useRef<LiveCall | null>(null)
  const latest = useRef({ thread, items, working })
  useEffect(() => {
    latest.current = { thread, items, working }
  })
  // What was in the conversation when the call began: only what comes after is news to tell.
  const seen = useRef<Set<string> | null>(null)
  const seenNeeds = useRef<Set<string>>(new Set())

  const caption = (who: 'you' | 'voice' | 'tool', text: string) =>
    setLines((ls) => {
      const last = ls[ls.length - 1]
      if (who !== 'tool' && last?.who === who && !last.done)
        return [...ls.slice(0, -1), { who, text: last.text + text }]
      return [...ls.slice(-40), { who, text }]
    })

  useEffect(() => {
    if (!key) return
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
            openQuestions: t.needs.map((n) => ({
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
    seen.current = new Set(its.map((i) => i.key))
    seenNeeds.current = new Set(t.needs.map((n) => n.id))
    const c = new LiveCall(key, briefing(t, its), tools, {
      onState: (s, w) => {
        setState(s)
        setWhy(w ?? null)
        if (s === 'live') setStarted(Date.now())
      },
      onCaption: caption,
      onTurnEnd: () => setLines((ls) => ls.map((l) => ({ ...l, done: true }))),
      onSpeaking: setSpeaking,
      onLevel: (l) => setLevel((p) => p * 0.6 + l * 0.4),
      onTool: (name, args) =>
        caption(
          'tool',
          name === 'send_to_thread'
            ? `→ thread: ${typeof args.text === 'string' ? args.text : ''}`
            : `→ ${name.replace(/_/g, ' ')}`,
        ),
    })
    call.current = c
    void c.start()
    return () => c.end()
  }, [key, sid, surface])

  // News from the thread while on the call: its finished messages, its questions, its turn ending.
  useEffect(() => {
    const c = call.current
    if (!c || !seen.current) return
    for (const i of items) {
      if (seen.current.has(i.key)) continue
      if (i.kind === 'agent' && i.streaming) continue
      seen.current.add(i.key)
      if (i.kind === 'agent') c.tell(`[Thread] said: ${clip(i.text, 2000)}`)
    }
    for (const n of thread.needs) {
      if (seenNeeds.current.has(n.id)) continue
      seenNeeds.current.add(n.id)
      c.tell(
        `[Thread] asks the person [${n.id}]: ${n.what}${n.options?.length ? ` Options: ${n.options.map((o) => o.label).join(' / ')}` : ''}`,
      )
    }
  }, [items, thread.needs])

  const wasWorking = useRef(working)
  useEffect(() => {
    if (wasWorking.current && !working)
      call.current?.tell('[Thread] finished its turn and is waiting.')
    wasWorking.current = working
  }, [working])

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [])

  const secs = Math.max(0, Math.floor((now - started) / 1000))
  const clock = `${String(Math.floor(secs / 60)).padStart(2, '0')}:${String(secs % 60).padStart(2, '0')}`
  const status =
    state === 'connecting'
      ? 'Connecting…'
      : state === 'failed'
        ? (why ?? 'The call failed.')
        : state === 'ended'
          ? 'Call ended'
          : speaking
            ? 'Speaking'
            : muted
              ? 'Muted'
              : 'Listening'

  return (
    <aside
      className="bg-background z-overlay shadow-float fixed top-14 right-3 bottom-3 flex w-[22rem] flex-col overflow-hidden rounded-xl border"
      data-call
      aria-label={`Call with ${thread.title}`}
    >
      <div className="flex items-center justify-between border-b px-4 py-3">
        <div className="text-strong min-w-0 truncate text-sm font-medium">
          {thread.title}
        </div>
        <div className="text-muted-foreground text-meta tabular-nums">
          {state === 'live' ? clock : ''}
        </div>
      </div>
      {!key ? (
        <KeyForm
          onKey={(k) => (setVoiceKey(k), setKey(k))}
          onCancel={onClose}
        />
      ) : (
        <>
          <div className="flex flex-col items-center gap-3 border-b px-4 py-6">
            <div
              className={cn(
                'bg-primary size-24 rounded-full transition-transform duration-150',
                state !== 'live' && 'opacity-40',
              )}
              style={{
                transform: `scale(${1 + (speaking ? 0.08 : Math.min(level * 1.5, 0.15))})`,
              }}
            />
            <div className="text-muted-foreground text-meta text-center">
              <span className="text-strong">{status}</span>
              {state === 'live' && working ? ' · thread is working' : ''}
            </div>
            {state === 'failed' && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  localStorage.removeItem(VOICE_KEY)
                  setKey(null)
                }}
              >
                Use another key
              </Button>
            )}
          </div>
          <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-4 py-3 text-sm">
            {lines.map((l, k) => (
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
              aria-label={muted ? 'Unmute' : 'Mute'}
              onClick={() => (call.current?.setMuted(!muted), setMuted(!muted))}
            >
              {muted ? <MicOff /> : <Mic />}
            </Button>
            <Button
              variant="default"
              tone="destructive"
              size="lg"
              shape="pill"
              aria-label="End call"
              onClick={() => (call.current?.end(), onClose())}
            >
              <PhoneOff />
              End
            </Button>
          </div>
        </>
      )}
    </aside>
  )
}

function KeyForm({
  onKey,
  onCancel,
}: {
  onKey: (k: string) => void
  onCancel: () => void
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
        This test calls Gemini Live from this browser with a Gemini API key of
        yours. It is kept in this browser only.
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
          Start call
        </Button>
      </div>
    </form>
  )
}
