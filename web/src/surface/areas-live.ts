import {
  MUTATION_ROUTES,
  Refused,
  workIdOf,
  type Capabilities,
  type Client,
  type FeedFrame,
  type MutationName,
  type Row,
  type SessionRow,
  type Storage,
} from '@opencomputer/sdk/computer'
import type { Host, Location as HostLocation } from './host'
import { NOWHERE } from './host'
import { AREA_KINDS } from './store/area-rows'
import type { AreasSource, SourceEvents } from './store/areas-source'
import { sayFailure } from './store/failure-text'
import { hurriedClient } from './store/hurried-client'
import { pageWake } from './store/page-wake'

// The areas and work of a signed-in person: an `AreasSource` over the Computer
// API, through the same client today's view uses (`hurriedClient`). The rows
// are the feed's; a line is a turn sent to a session; everything else is a
// mutation of design 025 section 8.4, under the name the store gives it. The
// conversation of a session is read through the host itself, as today's view
// reads it. Nothing here is made up: what the server does not give is left out.

// The client's keys, apart from those of today's view in the same storage:
// the two read the feed with different kinds, so each keeps its own cursor.
const KEYS = 'areas/'
const CAPABILITIES = 'surface/capabilities'

export function scoped(s: Storage, prefix: string): Storage {
  return {
    get: (key) => s.get(prefix + key),
    put: (key, value) => s.put(prefix + key, value),
    delete: (key) => s.delete(prefix + key),
    list: async (p) => (await s.list(prefix + p)).map(([key, value]) => [key.slice(prefix.length), value]),
    batch: s.batch ? (ops) => s.batch!(ops.map((op) => ('put' in op ? { put: prefix + op.put, value: op.value } : { delete: prefix + op.delete }))) : undefined,
  }
}

const keyOf = (r: { kind: string; id: string }) => `${r.kind}/${r.id}`
const held = (r: { kind: string }) => (AREA_KINDS as readonly string[]).includes(r.kind)

// Why the server said no, in words: its reason, else what its code means.
function words(e: unknown): Error {
  if (e instanceof Refused) return new Error(sayFailure(e).replace(/_/g, ' '))
  return new Error(e instanceof Error ? e.message : '')
}
const said = (w: { settled: Promise<void> }) =>
  w.settled.catch((e: unknown) => {
    throw words(e)
  })

const modelsOf = (c: unknown): AreasSource['models'] => {
  const models = (c as Capabilities | null)?.models
  return Array.isArray(models) ? models.map((m) => ({ id: m.id, label: m.name, default: m.default })) : []
}

export interface LiveAreas extends AreasSource {
  // Ends the client: its socket and its waits.
  close(): void
}

export async function liveAreas(o: {
  host: Host
  storage: Storage
  // Calls back when the network may be back; the page's own by default.
  wake?: (cb: () => void) => () => void
  // The client, where a test brings its own.
  client?: Client
}): Promise<LiveAreas> {
  const storage = scoped(o.storage, KEYS)
  const made = o.client ? { client: o.client, hurry: () => {} } : hurriedClient(o.host, storage)
  const { client, hurry } = made
  // The rows given to the store, by `kind/id`: a snapshot of the feed says
  // which of them are gone.
  const rows = new Map<string, Row>()
  let models: AreasSource['models'] = []
  try {
    await client.ready
    for (const [, row] of await storage.list('feed/row/')) if (held(row as Row)) rows.set(keyOf(row as Row), row as Row)
    models = modelsOf(await storage.get(CAPABILITIES))
  } catch {
    // Nothing kept on this device: the feed brings everything.
  }
  // What "new work here" offers: the computer's models, kept for the next
  // load. A mode is not offered: the capabilities name modes without words
  // for them, and today's view starts every session in the default one.
  void client
    .read<Capabilities>('/capabilities')
    .then((c) => {
      models = modelsOf(c)
      void storage.put(CAPABILITIES, c).catch(() => {})
    })
    .catch(() => {})

  const session = (sid: string) => rows.get(`session/${sid}`) as SessionRow | undefined

  const source: LiveAreas = {
    principal: { org: o.host.principal.org, subject: o.host.principal.subject },
    name: o.host.name ?? '',
    get models() {
      return models
    },
    modes: [],
    cached: () => [...rows.values()],

    open(on: SourceEvents) {
      const onFrame = (f: FeedFrame) => {
        const put = f.rows.filter(held)
        const gone = f.gone.filter(held)
        if (f.from === null) {
          // A snapshot: what it does not carry is gone.
          const now = new Set(put.map(keyOf))
          for (const [key, row] of rows) if (!now.has(key)) gone.push({ kind: row.kind, id: row.id })
          rows.clear()
        }
        for (const g of gone) rows.delete(keyOf(g))
        for (const r of put) rows.set(keyOf(r), r)
        if (put.length || gone.length) on.delta({ put, gone })
      }
      on.status(client.status.get())
      const stops = [
        client.status.subscribe((s) => on.status(s)),
        client.feed([...AREA_KINDS]).subscribe(onFrame),
        (o.wake ?? pageWake)(hurry),
      ]
      return () => {
        for (const stop of stops) stop()
      }
    },

    async say(a) {
      let sid = a.session
      if (a.opens) {
        if (!a.area) throw new Error('')
        await said(client.mutate('area.open', { areaId: a.area, sid }))
        // The area may have been given a session meanwhile, from elsewhere: the line goes to the one it has.
        const has = rows.get(`area/${a.area}`)
        if (has?.kind === 'area' && has.sessionId) sid = has.sessionId
      }
      await said(client.send(sid, a.text, { ifBusy: a.ifBusy, turnId: a.turnId }))
    },

    start(a) {
      const { model, mode } = a.settings
      return said(
        client.mutate('work.start', {
          areaId: a.area,
          workId: workIdOf(a.session),
          brief: a.text,
          turnId: a.turnId,
          ...(model ? { model } : {}),
          ...(mode ? { mode } : {}),
        }),
      )
    },

    mutate(name, args) {
      if (!(name in MUTATION_ROUTES)) return Promise.reject(new Error('not available here'))
      return said(client.mutate(name as MutationName, args as never))
    },

    answerSession(a) {
      return said(a.answer ? client.answer(a.session, a.ask, a.answer) : client.dismiss(a.session, a.ask))
    },

    // As today's thread view sets one: to the session's sealed store, then a
    // line that tells the agent, queued behind a turn still running.
    async setSecret(a) {
      try {
        await client.setSecret(a.session, a.name, { value: a.value, file: a.file })
      } catch (e) {
        throw words(e)
      }
      const st = session(a.session)?.status
      void client.send(
        a.session,
        `Secret $${a.name} is set for this session. It is available in your next command${a.file ? ' as the path of a file holding it' : ''}. Continue.`,
        { ifBusy: st === 'running' || st === 'starting' ? 'queue' : undefined },
      )
    },

    attach(a) {
      const { id, state } = client.attach(a.session, a.file)
      return new Promise<string>((resolve, reject) => {
        let stop = () => {}
        const look = () => {
          const now = state.get()
          if (now.state !== 'ready' && now.state !== 'failed') return
          stop()
          if (now.state === 'ready') resolve(id)
          else reject(new Error(now.error ? sayFailure(now.error) : ''))
        }
        stop = state.subscribe(look)
        look()
      })
    },

    // The host of today's view, with no address of its own: where the
    // conversation is open is this view's to say, and so is what it notifies.
    conversations() {
      let here: HostLocation = NOWHERE
      const host: Host = {
        ...o.host,
        link: undefined,
        location: {
          get: () => here,
          set: (loc) => {
            here = loc
          },
          onChange: () => () => {},
        },
        notify() {},
        badge() {},
        onOpen() {},
        onAnswer: undefined,
      }
      return { host, close() {} }
    },

    close() {
      client.close()
    },
  }
  return source
}
