import type { Answer, Row } from '@opencomputer/sdk/computer'
import type { Host } from '../host'
import type { Delta } from './area-rows'

// What the store of areas and work stands on: the rows, live, and the acts a
// person takes. The demo implements it over a fixture (`areas-demo.ts`); the
// web host will implement it over the feed, the turns route and the mutations
// of design 025 section 8.4. Nothing above this seam knows which it is.

export type Status = 'connecting' | 'online' | 'offline' | 'outdated'

export interface SourceEvents {
  delta(d: Delta): void
  status(s: Status): void
  // What a session is doing, in a word ("Reading"), while its turn runs; null when it stops.
  doing(session: string, what: string | null): void
}

export interface SayArgs {
  session: string
  // The area has no session yet: `area.open` with this id (made by the client) comes first.
  opens: boolean
  area: string | null
  work: string | null
  turnId: string
  text: string
  ifBusy: 'steer' | 'queue' | 'interrupt'
}

export interface StartArgs {
  area: string
  // Made by the client; the work's id is `workIdOf(session)`.
  session: string
  turnId: string
  text: string
  settings: { model: string | null; mode: string | null }
}

export interface AreasSource {
  principal: { org: string; subject: string }
  // The person's name, for the account mark.
  name: string
  // What "new work here" offers.
  models: readonly { id: string; label: string; default?: boolean }[]
  modes: readonly { id: string; label: string; default?: boolean }[]
  // The rows this device already holds, drawn at once while the live read connects.
  cached(): Row[]
  // Starts the live read; returns its stop.
  open(on: SourceEvents): () => void
  // The acts. Each resolves once the server has it and rejects with the
  // words to show when it was refused or could not be delivered.
  say(a: SayArgs): Promise<void>
  start(a: StartArgs): Promise<void>
  mutate(name: string, args: Record<string, unknown>): Promise<void>
  // The host one session's conversation is read through in focus
  // (`SessionView`, 025 §8.12.2). Absent: focus shows no conversation yet.
  sessions?(): Host
  // A harness ask of a session (an approval, a plan, a question) answered;
  // `answer` null dismisses it. The session's row returns with the ask closed.
  answerSession?(a: { session: string; ask: string; answer: Answer | null }): Promise<void>
  // A secret a session asked for, put in its sealed store; the value is never
  // kept or logged here.
  setSecret?(a: { session: string; name: string; value: string; file: boolean }): Promise<void>
  // A file for a `provide` ask, uploaded to the session that asked; resolves
  // to the attachment's id, which the answer carries.
  attach?(a: { session: string; file: File }): Promise<string>
  // What the conversation component (ui/SessionView.tsx) reads one session's
  // transcript through, for the in-depth view: a `Host` of today's surface.
  // Closed when the view closes. A source without it shows no transcript.
  conversations?(): { host: Host; close(): void }
}
