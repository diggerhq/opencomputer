// Inspect's reads over the recording (host-demo.ts): the session list, one
// session, its usage and computer, and its events filtered as the server
// filters them (callId, types, before, limit). Answered from what the
// recording holds; the one addition is the tools' input and output of the
// first thread, which the recording left out, so the transcript has them to
// draw.

type Ev = {
  id: string
  seq: number
  type: string
  turnId: string | null
  data: Record<string, unknown> | null
  [k: string]: unknown
}
type Row = { kind: string; id: string; [k: string]: unknown }
type Replies = Record<string, unknown>

const IO: Record<string, { input: unknown; output: string }> = {
  c1: {
    input: { command: 'cat .github/workflows/ci.yml' },
    output: [
      'name: ci',
      'on: [push, pull_request]',
      'jobs:',
      '  build:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - uses: actions/checkout@v4',
      '      - uses: actions/cache@v4',
      '        with:',
      '          path: ~/.npm',
      "          key: npm-${{ hashFiles('package-lock.json', '**/mtime') }}",
      '      - run: npm ci',
      '      - run: npm test',
    ].join('\n'),
  },
  c2: {
    input: { command: 'grep -rn "actions/cache" .github/' },
    output: '.github/workflows/ci.yml:8:      - uses: actions/cache@v4',
  },
  c3: {
    input: { command: 'cat package.json' },
    output:
      '{\n  "name": "web",\n  "scripts": {\n    "build": "vite build",\n    "test": "vitest run"\n  }\n}',
  },
  c4: {
    input: { command: 'gh run list --limit 20 --json conclusion,createdAt' },
    output:
      '[{"conclusion":"success","createdAt":"2026-11-26T17:02:11Z"},\n {"conclusion":"success","createdAt":"2026-11-26T15:40:52Z"},\n …18 more]',
  },
  c5: {
    input: { command: 'gh run view 1182 --log | grep -i cache' },
    output:
      'build  Cache not found for input keys: npm-6f1c0e…\nbuild  Post job cleanup: cache saved with key npm-6f1c0e…',
  },
  c6: {
    input: { command: 'npm ci --timing' },
    output:
      'added 1184 packages in 4m 12s\nnpm timing reify:fetch Completed in 231804ms',
  },
  c7: {
    input: {
      file_path: '.github/workflows/ci.yml',
      old_string: "key: npm-${{ hashFiles('package-lock.json', '**/mtime') }}",
      new_string: "key: npm-${{ hashFiles('package-lock.json') }}",
    },
    output: 'The file .github/workflows/ci.yml has been updated.',
  },
  c8: {
    input: { command: 'act -j build --dryrun' },
    output:
      '*DRYRUN* [ci/build] ✅  Success - Main actions/cache@v4\n*DRYRUN* [ci/build] 🏁  Job succeeded',
  },
}

const withIO = (e: Ev): Ev => {
  const io = e.data && IO[String(e.data.callId)]
  if (!io) return e
  if (e.type === 'tool.started')
    return { ...e, data: { ...e.data, input: io.input, inputTruncated: false } }
  if (e.type === 'tool.completed')
    return {
      ...e,
      data: {
        ...e.data,
        output: io.output,
        outputTruncated: false,
        durationMs: 1840,
      },
    }
  return e
}

const eventsIn = (replies: Replies, sid: string): Ev[] =>
  (
    (replies[`/sessions/${sid}/events`] as { events?: Ev[] } | undefined)
      ?.events ?? []
  ).map(withIO)

function sessions(replies: Replies): Record<string, unknown>[] {
  const rows = (replies['/feed'] as { rows: Row[] }).rows
  const agents = new Set(
    rows.filter((r) => r.kind === 'track').map((r) => r.agentSession),
  )
  const places = new Map(
    rows.filter((r) => r.kind === 'place').map((r) => [r.id, r]),
  )
  return rows
    .filter((r) => r.kind === 'session' && !agents.has(r.id))
    .map((r) => {
      const s: Record<string, unknown> = { ...r }
      delete s.kind
      delete s.version
      s.parentSession = places.get(r.id)?.parentSession ?? null
      s.trackId = places.get(r.id)?.trackId ?? null
      return s
    })
    .sort((a, b) =>
      String(b.lastActiveAt).localeCompare(String(a.lastActiveAt)),
    )
}

function usage(events: Ev[]) {
  const zero = {
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    cachedTokens: 0,
    cacheWriteTokens: 0,
  }
  type T = typeof zero
  const add = (t: T, d: Record<string, unknown>) => {
    for (const k of Object.keys(zero) as (keyof T)[])
      t[k] += typeof d[k] === 'number' ? d[k] : 0
  }
  const turns = new Map<
    string,
    T & {
      turnId: string
      status: string
      startedAt: string | null
      endedAt: string | null
      model: string | null
    }
  >()
  for (const e of events) {
    if (!e.turnId) continue
    let t = turns.get(e.turnId)
    if (!t)
      turns.set(
        e.turnId,
        (t = {
          ...zero,
          turnId: e.turnId,
          status: 'running',
          startedAt: null,
          endedAt: null,
          model: null,
        }),
      )
    if (e.type === 'turn.started') {
      t.startedAt = String(e.createdAt)
      t.model = typeof e.data?.model === 'string' ? e.data.model : null
    }
    if (e.type === 'usage.recorded' && e.data) add(t, e.data)
    if (e.type.startsWith('turn.') && e.type !== 'turn.started') {
      t.status = e.type.slice(5)
      t.endedAt = String(e.createdAt)
    }
  }
  const total = { ...zero, turns: turns.size }
  for (const t of turns.values()) add(total, t)
  return {
    usage: { total, turns: [...turns.values()], more: false },
    lastSeq: Math.max(0, ...events.map((e) => e.seq)),
  }
}

/** Inspect's read of `url`, or undefined when it is not one. */
export function inspectReply(
  url: URL,
  replies: Replies,
): { status: number; body: unknown } | undefined {
  const p = url.pathname
  const q = url.searchParams
  if (p === '/sessions') {
    const parent = q.get('parent')
    return {
      status: 200,
      body: {
        sessions: sessions(replies).filter(
          (s) => !parent || s.parentSession === parent,
        ),
        nextCursor: null,
      },
    }
  }
  const m = /^\/sessions\/([^/]+)(\/usage|\/computer|\/events)?$/.exec(p)
  if (!m) return undefined
  const sid = m[1]
  const row = sessions(replies).find((s) => s.id === sid)
  if (!m[2])
    return row
      ? { status: 200, body: { session: row } }
      : { status: 404, body: { error: { code: 'not_found' } } }
  if (m[2] === '/usage')
    return { status: 200, body: usage(eventsIn(replies, sid)) }
  if (m[2] === '/computer')
    return {
      status: 200,
      body: {
        computer: {
          machine: {
            state: 'ready',
            connected: true,
            vcpus: 2,
            memoryGiB: 4,
            diskGiB: 20,
            lastError: null,
            createdAt: '2026-11-20T09:12:03Z',
            updatedAt: '2026-11-26T18:14:40Z',
            shared: true,
          },
          thread: {
            runner: 'idle',
            activeTurnId: null,
            model: 'claude-opus-5-5',
            effort: null,
            mode: 'bypassPermissions',
            workspace: '/workspace',
          },
        },
      },
    }
  // Events: the live tail's reads stay host-demo's; Inspect's filtered reads are answered here.
  if (q.has('after')) return undefined
  let events = eventsIn(replies, sid)
  const callId = q.get('callId')
  const types = q.get('types')?.split(',').filter(Boolean)
  const before = q.get('before')
  const limit = Number(q.get('limit') ?? 500)
  if (callId) events = events.filter((e) => e.data?.callId === callId)
  if (types)
    events = events.filter((e) =>
      types.some((t) =>
        t.endsWith('.*') ? e.type.startsWith(t.slice(0, -1)) : e.type === t,
      ),
    )
  let hasMore = false
  if (before !== null) {
    const below = /^\d+$/.test(before)
      ? Number(before)
      : Number(before.split('.').pop())
    events = events.filter((e) => e.seq < below)
    hasMore = events.length > limit
    events = events.slice(-limit)
  } else if (q.has('limit') || callId || types) {
    hasMore = events.length > limit
    events = events.slice(0, limit)
  } else return undefined
  const recorded = replies[`/sessions/${sid}/events`] as {
    cursor: string
    lastSeq: number
  }
  return {
    status: 200,
    body: {
      events,
      hasMore,
      cursor: recorded?.cursor ?? null,
      lastSeq: recorded?.lastSeq ?? 0,
      earlier: hasMore && events[0] ? String(events[0].seq) : null,
      gaps: [],
      raw: true,
    },
  }
}

/** The recorded events of the live tail, with the tools' input and output. */
export const withToolIO = (recorded: unknown): unknown => {
  const r = recorded as { events?: Ev[] }
  return r?.events ? { ...r, events: r.events.map(withIO) } : recorded
}
