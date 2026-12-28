// Records what a Session sends to Slack beside what the machine reports of the
// same turns (design 029, S2): one ordered timeline of the journal's events,
// the live deltas, every Slack call at the client boundary and its outcome,
// each with the time it happened. A fixture is that timeline; the replay test
// feeds its inputs to the Slack projection and expects its calls.
//
// Source: a scripted harness and a fake Slack client on fake timers, so times
// are exact and a fixture is the same on every run. It is not a recording of
// Slack: what only a real workspace can show is listed in 029 under S2.
// Imported by *.test.ts only.

import type { WebClient } from '@slack/web-api';
import type { JournalDelta, JournalEvent } from '../../protocol.js';
import type { GateKind, HarnessEvent } from '../harness/types.js';

/** What a scenario did to the session that is not a harness record: a person's message (in Slack, or from the web), command or press, a gated call, a file or a card the agent sent, the harness process ending. */
export type Act =
  | { act: 'platform'; text: string }
  | { act: 'send'; text: string; user: string; mentioned: boolean | 'inline' }
  | { act: 'web'; text: string; ifBusy: 'steer' | 'queue' }
  | { act: 'gate'; name: string; input: Record<string, unknown>; id: string; kind: GateKind; description?: string }
  | { act: 'press'; value: string; user: string }
  | { act: 'file'; args: { path: string; comment?: string; title?: string }; callId: string }
  | { act: 'card'; spec: unknown; callId: string }
  | { act: 'command'; raw: string; user: string }
  | { act: 'crash'; message: string };

/**
 * `source`: what the session was told, where it was told (every harness record
 * but the live deltas, which the journal's deltas carry one for one, and every
 * act). The replay may not read it: it reads the journal, and takes from the
 * source only the facts it names as missing from the journal.
 */
export type Entry =
  | { at: number; in: 'source'; what: HarnessEvent | Act }
  | { at: number; in: 'event'; event: JournalEvent }
  | { at: number; in: 'delta'; delta: JournalDelta }
  | { at: number; out: 'call'; n: number; method: string; args: unknown }
  | { at: number; out: 'result'; n: number; ok: true; value: unknown }
  | { at: number; out: 'result'; n: number; ok: false; error: string };

export interface Fixture {
  name: string;
  /** Where it was recorded. */
  source: 'fake-client';
  /** The session it was recorded in, where not a thread's: given to a replay, as all a session holds of its place in Slack is. */
  kind?: 'channel';
  entries: Entry[];
}

/** What Slack answers to a call: `error` refuses it with Slack's error code; `ms` is how long it takes. */
export type Answer = { error?: string; ms?: number };
export type Script = (method: string, args: Record<string, unknown>, nth: number) => Answer | undefined;

/** What a Slack call takes to answer here. */
export const LATENCY_MS = 40;

export class Timeline {
  readonly entries: Entry[] = [];
  constructor(private t0: number) {}
  at() {
    return Date.now() - this.t0;
  }
  source = (what: HarnessEvent | Act) => void this.entries.push({ at: this.at(), in: 'source', what: structuredClone(what) });
  event = (event: JournalEvent) => void this.entries.push({ at: this.at(), in: 'event', event: structuredClone(event) });
  delta = (delta: JournalDelta) => void this.entries.push({ at: this.at(), in: 'delta', delta: structuredClone(delta) });
}

/** A Slack client that records every call and its outcome, answers after a delay, and refuses what `script` says. */
export function recordingSlack(tl: Timeline, script: Script = () => undefined, scopes = ['chat:write']): WebClient {
  let n = 0;
  let ts = 0;
  let file = 0;
  const nth = new Map<string, number>();
  const node = (names: string[]): unknown =>
    new Proxy(() => {}, {
      get: (_, k) => (k === 'then' ? undefined : k === 'token' ? 'xoxb-fake' : node([...names, String(k)])),
      apply: async (_, __, [args]) => {
        const method = names.join('.');
        const call = ++n;
        const i = (nth.get(method) ?? 0) + 1;
        nth.set(method, i);
        tl.entries.push({ at: tl.at(), out: 'call', n: call, method, args: structuredClone(args ?? null) });
        const a = script(method, args ?? {}, i) ?? {};
        await new Promise((r) => setTimeout(r, a.ms ?? LATENCY_MS));
        if (a.error) {
          tl.entries.push({ at: tl.at(), out: 'result', n: call, ok: false, error: a.error });
          throw Object.assign(new Error(`An API error occurred: ${a.error}`), { code: 'slack_webapi_platform_error', data: { ok: false, error: a.error } });
        }
        const value =
          method === 'users.info' ? { ok: true, user: { profile: { display_name: `name-${args.user}`, image_192: `https://img.invalid/${args.user}` } } }
          : method === 'auth.test' ? { ok: true, response_metadata: { scopes } }
          : method === 'conversations.info' ? { ok: true, channel: { name: 'eng' } }
          : method === 'files.getUploadURLExternal' ? { ok: true, upload_url: 'https://upload.invalid/u', file_id: `F${++file}` }
          : /^chat\.(postMessage|startStream)$/.test(method) ? { ok: true, ts: `1.${++ts}` }
          : { ok: true };
        tl.entries.push({ at: tl.at(), out: 'result', n: call, ok: true, value });
        return value;
      },
    });
  return node([]) as WebClient;
}

const ID = /\b(?:(cs|tn|ev|ak|ask|sa|at|cd|msg|run|think|compact)[_-][0-9A-Za-z-]{8,}|(?<=\b[a-z]:)[0-9a-f]{8}(?=:)|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/g;

/** The fixture with every minted id replaced by its kind and order of first appearance, so two recordings of one scenario are equal. */
export function stable(name: string, entries: Entry[], kind?: 'thread' | 'channel'): Fixture {
  const seen = new Map<string, string>();
  const count = new Map<string, number>();
  const text = JSON.stringify(entries).replace(ID, (id, kind?: string) => {
    let to = seen.get(id);
    if (!to) {
      const k = kind ?? 'id';
      const i = (count.get(k) ?? 0) + 1;
      count.set(k, i);
      seen.set(id, (to = `${k}#${i}`));
    }
    return to;
  });
  return { name, source: 'fake-client', ...(kind === 'channel' ? { kind } : {}), entries: JSON.parse(text) };
}
