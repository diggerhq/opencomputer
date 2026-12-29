import type { ApiEvent } from '@opencomputer/sdk/computer'

// The transcript as a terminal draws it (work 026, 4.4 and 4.5): one or more
// lines for every event, in seq order, nothing folded or clipped. What the
// server clipped says so; what it lost (a missing blob) says so too.

export type LineKind =
  | 'you' // > what was sent
  | 'call' // ● a tool call, an ask
  | 'out' // ⎿ what it answered
  | 'err' // a failure
  | 'say' // ● what the agent said
  | 'think' // ✻ its reasoning
  | 'dim' // the log's own events
  | 'gap' // an event whose body is gone

export type Line = {
  key: string
  seq: number
  kind: LineKind
  text: string
  // Under the head, indented: a tool's input, an output, a JSON body.
  body?: string
  // After the text, faint.
  meta?: string
  callId?: string
  at: string
  // The secrets the runner redacted in it, by name (`[secret:NAME]`).
  secrets?: string[]
}

// The runner's cap on a tool's input, output and failure message (64 KiB of
// UTF-16 units, computer/src/runner/api/tap.ts TOOL_JSON_MAX). `tool.failed`
// carries no flag: a message exactly this long was cut there.
export const TOOL_JSON_MAX = 64 * 1024

// What the runner writes for a secret's value (runner/session-secrets.ts).
const SECRET = /\[secret:([A-Za-z_][A-Za-z0-9_]*)\]/g
const secretsIn = (...texts: (string | undefined)[]): string[] | undefined => {
  const names = new Set<string>()
  for (const t of texts)
    if (t && t.includes('[secret:'))
      for (const m of t.matchAll(SECRET)) names.add(m[1])
  return names.size ? [...names] : undefined
}

type Data = Record<string, unknown>
const obj = (v: unknown): Data =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Data) : {}
const str = (v: unknown): string | null =>
  typeof v === 'string' ? v : typeof v === 'number' ? String(v) : null

/** A value as written: strings as they are, flat records as `key: value`, the rest as JSON. */
export function show(v: unknown): string {
  if (v === undefined || v === null) return ''
  if (typeof v === 'string') return v
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  // Content blocks (`[{type:"text",text}]`): their text.
  if (
    Array.isArray(v) &&
    v.every((b) => typeof obj(b).text === 'string' && obj(b).type === 'text')
  )
    return v.map((b) => obj(b).text as string).join('\n')
  const flat = obj(v)
  const keys = Object.keys(flat)
  if (
    !Array.isArray(v) &&
    keys.length > 0 &&
    keys.every((k) => ['string', 'number', 'boolean'].includes(typeof flat[k]))
  )
    return keys
      .map((k) => {
        const s = String(flat[k])
        return s.includes('\n')
          ? `${k}:\n  ${s.split('\n').join('\n  ')}`
          : `${k}: ${s}`
      })
      .join('\n')
  return JSON.stringify(v, null, 2)
}

const n = (v: unknown) =>
  typeof v === 'number' ? v.toLocaleString('en-US') : '0'
const ms = (v: unknown) =>
  typeof v === 'number'
    ? v < 1000
      ? `${v}ms`
      : `${(v / 1000).toFixed(1)}s`
    : null
const join = (...parts: (string | null | undefined | false)[]) =>
  parts.filter(Boolean).join(' · ')

function one(e: ApiEvent, gone: boolean): Omit<Line, 'key' | 'seq' | 'at'>[] {
  if (gone)
    return [
      {
        kind: 'gap',
        text: `${e.type}: its body is missing from storage (blob_missing)`,
      },
    ]
  const d = obj(e.data)
  const callId = str(d.callId) ?? undefined
  switch (e.type) {
    case 'message.received':
      return [
        {
          kind: 'you',
          text: `> ${show(d.input)}`,
          meta: join(
            e.actor?.name ?? e.actor?.id,
            str(d.ifBusy) && `ifBusy ${str(d.ifBusy)}`,
            str(d.delivery),
            Array.isArray(d.attachments) &&
              d.attachments.length > 0 &&
              `${d.attachments.length} files`,
          ),
        },
      ]
    case 'turn.started': {
      const t = obj(d.turn)
      return [
        {
          kind: 'dim',
          text: `✻ turn ${e.turnId ?? ''} started`,
          meta: join(
            str(d.model),
            str(d.effort),
            str(d.mode),
            str(t.trigger) && `by ${str(t.trigger)}`,
          ),
        },
      ]
    }
    case 'reasoning.completed':
      return [
        {
          kind: 'think',
          text: '✻ thinking',
          body: show(d.text),
          meta:
            join(
              ms(d.durationMs),
              d.redacted === true && 'redacted by the model: not readable',
            ) || undefined,
        },
      ]
    case 'message.completed':
      return [{ kind: 'say', text: `● ${show(d.text)}` }]
    case 'tool.started': {
      const input = d.input === undefined ? undefined : show(d.input)
      return [
        {
          kind: 'call',
          text: `● ${str(d.toolName) ?? 'tool'}(${str(d.title) ?? ''})`,
          body: input,
          meta: join(
            callId,
            str(d.parentCallId) && `in ${str(d.parentCallId)}`,
            d.inputTruncated === true && 'input clipped by the server',
          ),
          callId,
        },
      ]
    }
    case 'tool.completed':
      return [
        {
          kind: 'out',
          text: `⎿ ${str(d.toolName) ?? 'tool'} done`,
          body: d.output === undefined ? undefined : show(d.output),
          meta: join(
            callId,
            ms(d.durationMs),
            d.outputTruncated === true && 'output clipped by the server',
          ),
          callId,
        },
      ]
    case 'tool.failed': {
      // The failure's text is `message`; older rows may carry `error` or `output`.
      const body = show(d.message ?? d.error ?? d.output)
      return [
        {
          kind: 'err',
          text: `⎿ ${str(d.toolName) ?? 'tool'} failed`,
          body,
          meta: join(
            callId,
            ms(d.durationMs),
            str(d.settledBy) && `settled by ${str(d.settledBy)}`,
            typeof d.message === 'string' &&
              d.message.length >= TOOL_JSON_MAX &&
              'message clipped by the server at 64 KiB',
          ),
          callId,
        },
      ]
    }
    case 'usage.recorded':
      return [
        {
          kind: 'dim',
          text: `✻ usage · in ${n(d.inputTokens)} · out ${n(d.outputTokens)} · thinking ${n(d.reasoningTokens)} · cached ${n(d.cachedTokens)} · cache write ${n(d.cacheWriteTokens)}`,
        },
      ]
    case 'turn.completed':
      return [
        {
          kind: 'dim',
          text: '✻ turn ended',
          meta: join(ms(d.durationMs), str(d.reason)),
        },
      ]
    case 'turn.failed': {
      const err = obj(d.error)
      return [
        {
          kind: 'err',
          text: `■ turn failed: ${str(err.code) ?? ''} ${str(err.message) ?? ''}`.trim(),
          body: show(d),
        },
      ]
    }
    case 'turn.cancelled':
      return [
        {
          kind: 'dim',
          text: '■ turn cancelled',
          meta: join(str(d.reason), d.forced === true && 'forced'),
        },
      ]
    case 'session.status_changed':
      return [
        {
          kind: 'dim',
          text: `※ ${str(d.from) ?? 'new'} → ${str(d.to) ?? '?'}`,
        },
      ]
    case 'ask.opened': {
      const a = obj(d.ask)
      return [
        {
          kind: 'call',
          text: `● ask(${str(a.kind) ?? ''}) ${str(a.id) ?? ''}`,
          body: show(a),
        },
      ]
    }
    case 'ask.closed':
      return [{ kind: 'out', text: '⎿ ask closed', body: show(d) }]
    case 'subagent.started':
    case 'subagent.ended':
      return [
        {
          kind: e.type === 'subagent.started' ? 'call' : 'out',
          text: `${e.type === 'subagent.started' ? '●' : '⎿'} ${e.type}`,
          body: show(d),
          callId,
        },
      ]
    default:
      // Every other event, as the log holds it.
      return [
        {
          kind: 'dim',
          text: `· ${e.type}`,
          body: e.data === null || e.data === undefined ? undefined : show(d),
        },
      ]
  }
}

// An event's lines, made once: a long log is drawn again on every event that lands.
const made = new WeakMap<ApiEvent, { gone: boolean; lines: Line[] }>()

function linesOfOne(e: ApiEvent, gone: boolean): Line[] {
  const had = made.get(e)
  if (had && had.gone === gone) return had.lines
  const lines = one(e, gone).map((l, i) => ({
    ...l,
    key: `${e.seq}.${i}`,
    seq: e.seq,
    at: e.createdAt,
    secrets: secretsIn(l.text, l.body),
  }))
  made.set(e, { gone, lines })
  return lines
}

/** `events` in seq order; `gaps`, the seqs whose bodies are missing. */
export function linesOf(
  events: readonly ApiEvent[],
  gaps: ReadonlySet<number>,
): Line[] {
  const out: Line[] = []
  for (const e of events) out.push(...linesOfOne(e, gaps.has(e.seq)))
  return out
}

/** `text` split around the runner's `[secret:NAME]` marks, to draw them apart. */
export function splitSecrets(
  text: string,
): { text: string; secret: boolean }[] {
  if (!text.includes('[secret:')) return [{ text, secret: false }]
  const out: { text: string; secret: boolean }[] = []
  let at = 0
  for (const m of text.matchAll(SECRET)) {
    if (m.index > at) out.push({ text: text.slice(at, m.index), secret: false })
    out.push({ text: m[0], secret: true })
    at = m.index + m[0].length
  }
  if (at < text.length) out.push({ text: text.slice(at), secret: false })
  return out
}

/** The calls started and not yet ended in `events`: what is running now. */
export function openCalls(events: readonly ApiEvent[]): ApiEvent[] {
  const open = new Map<string, ApiEvent>()
  for (const e of events) {
    const id = str(obj(e.data).callId)
    if (!id) continue
    if (e.type === 'tool.started') open.set(id, e)
    else if (e.type === 'tool.completed' || e.type === 'tool.failed')
      open.delete(id)
  }
  return [...open.values()]
}

/** The tools `events` used, by name, with how many calls. */
export function toolsUsed(events: readonly ApiEvent[]): [string, number][] {
  const count = new Map<string, number>()
  for (const e of events) {
    if (e.type !== 'tool.started') continue
    const name = str(obj(e.data).toolName) ?? 'tool'
    count.set(name, (count.get(name) ?? 0) + 1)
  }
  return [...count].sort((a, b) => b[1] - a[1])
}
