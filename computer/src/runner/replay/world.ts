// The world a fixture is recorded in and replayed in (design 029, S2): a
// Session over a scripted harness and a scripted Slack client, its journal
// open beside it, on fake timers from one fixed instant. Everything done to
// the session goes through here, so the timeline holds it at its source.
// Imported by *.test.ts only, after their mocks.

import { randomUUID } from 'node:crypto';
import { renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { vi } from 'vitest';
import { openLog, tempSession } from '../../api/testing.js';
import type { GateKind, HarnessEvent } from '../harness/types.js';
import type { ApiInput9 } from '../../../contracts/host/input.js';
import { labelled, messageParts } from '../names.js';
import type { Script } from './record.js';

export const T0 = Date.parse('2026-10-26T00:00:00Z');
/** The Slack surface its messages come from. */
const SURFACE = 'sf_cccccccccccccccc';
const OWNER = { id: 'usr_ann', name: 'Ann', dir: 'u1', gitName: 'Ann', gitEmail: 'ann@x' };
const OWNER_SLACK = 'U1';

/** A step of fake time, ms. */
const STEP = 20;
/** A file request this process has not had its answer to. */
const onDisk = () => process.getActiveResourcesInfo().some((r) => r.startsWith('FSReq') || r === 'CloseReq');
/** Lets what does not run on fake time run to its end, however long it really takes: Effect's scheduler (immediates) and the file system. */
export async function spin() {
  for (let quiet = 0; quiet < 10; quiet = onDisk() ? 0 : quiet + 1) await new Promise((r) => setImmediate(r));
}

export interface WorldOptions {
  script?: Script;
  kind?: 'thread' | 'channel';
  fresh?: boolean;
  /** Messages go in typed (contracts/host/input.ts), not as Slack has them. */
  typed?: boolean;
}

/** Returns the world and what to run when the test ends. */
export async function world(o: WorldOptions = {}) {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'], now: T0 });
  // A file's bytes go to Slack's upload URL with fetch.
  vi.stubGlobal('fetch', async () => new Response('OK'));
  const T = await import('../api/testing.js');
  const R = await import('./record.js');
  const { SessionApi } = await import('../api/api.js');
  const { PersonInput } = await import('../person-input.js');
  const tl = new R.Timeline(T0);
  const t = T.fakeSession([], { kind: o.kind, fresh: o.fresh, slack: R.recordingSlack(tl, o.script) });
  const sess = t.sess;
  // Test files run side by side and share this folder: the file appears whole, never half written.
  const chart = path.join(T.CWD, 'chart.png');
  const part = `${chart}.${randomUUID()}`;
  writeFileSync(part, Buffer.from('89504e470d0a1a0a', 'hex'));
  renameSync(part, chart);
  const tmp = tempSession();
  const log = await openLog(tmp.file, tmp.sessionId);
  // As main.ts hands a person's message to the session.
  const people = new PersonInput({ take: () => sess, refusal: () => undefined, fetch: async () => [], stage: () => {} });
  const api = new SessionApi(log, sess, { owner: OWNER, ownerSlackId: OWNER_SLACK, said: (text, input, from) => people.handle(text, input, from), suspend: () => {} });
  const sub = log.subscribe({ deltas: true, onEvent: tl.event, onDelta: tl.delta, onDetached: () => {} });
  if ('error' in sub) throw new Error(sub.error.message);
  const pending: Promise<unknown>[] = [];
  const named = new Set<string>();
  const close = async () => (sub.close(), sess.end(), await log.release(), tmp.cleanup());

  /** Time passes: fake time in steps, with what runs off it in between. */
  const pass = async (ms: number) => {
    for (let left = ms; left > 0; left -= STEP) {
      await vi.advanceTimersByTimeAsync(Math.min(STEP, left));
      await spin();
    }
  };
  /** One harness record, as the model's stream delivers it. */
  const feed = (e: HarnessEvent) => {
    if (e.t !== 'live') tl.source(e);
    t.h.push(e);
  };
  return {
    T,
    R,
    t,
    tl,
    api,
    sess,
    close,
    pass,
    feed,
    /** The harness's records one at a time, `ms` apart, as a model streams them. */
    async stream(ms: number, ...es: HarnessEvent[]) {
      for (const e of es) {
        feed(e);
        await vi.advanceTimersByTimeAsync(ms);
        await spin();
      }
    },
    platform(text: string) {
      tl.source({ act: 'platform', text });
      pending.push(sess.send(text, undefined, [], undefined, { actor: { id: 'system', name: 'OpenComputer', via: 'api', client: null }, sender: 'OpenComputer' }));
    },
    /** A message from the web, by someone who is not the owner (their words are quoted into the thread, with no lookup). */
    web(text: string, ifBusy: 'steer' | 'queue' = 'steer') {
      tl.source({ act: 'web', text, ifBusy });
      pending.push(api.call('turns.send', { sessionId: tmp.sessionId, input: text, ifBusy }, { actor: { id: 'usr_bob', name: 'Bob', via: 'api', client: 'test/1' }, member: 'usr_bob' }));
    },
    /** A person's Slack message, by the call the platform makes for one; settled by `done()`. */
    send(text: string, user = 'U1', mentioned: boolean | 'inline' = true) {
      tl.source({ act: 'send', text, user, mentioned });
      const actor = user === OWNER_SLACK ? { id: OWNER.id, name: OWNER.name } : { id: user, name: user };
      const call = async (input: ApiInput9) => {
        const r = await api.call('turns.send', { sessionId: tmp.sessionId, input: text }, { actor: { ...actor, via: 'slack', client: null }, member: actor.id, surfaceId: SURFACE, input });
        if (r.error) throw new Error(r.error.message);
      };
      const authority = user === OWNER_SLACK ? 'owner' : 'driver';
      const inline = mentioned === 'inline';
      // No `ts`: a message's 👀 is the Slack actor's, so none is recorded here.
      if (!o.typed) return void pending.push(call({ authority, as: 'slack-turn', turn: { userId: user, ts: '', mentioned: !!mentioned, mentionedInline: inline } }));
      // As the platform sends it: the names were asked there, at the same cost, and the text comes whole.
      const asked = [user, 'where'].filter((x) => !named.has(x) && named.add(x));
      const typed = async () => {
        if (asked.length) await new Promise((r) => setTimeout(r, R.LATENCY_MS));
        const { words, body } = messageParts(text, '');
        const said = await labelled({ nameOf: async (id) => `name-${id}`, where: async () => '#eng' }, words, user, mentioned, body);
        await call({ authority, as: 'typed', input: { kind: 'message', original: text, words: said.words, text: said.input, sender: { id: user, name: `name-${user}`, addressed: !!mentioned, mentionedInline: inline } } });
      };
      pending.push(typed());
    },
    gate(name: string, input: Record<string, unknown>, id: string, kind: GateKind, description?: string) {
      tl.source({ act: 'gate', name, input, id, kind, ...(description ? { description } : {}) });
      t.gate(name, input, id, kind, true, description);
    },
    /** A button on the newest open prompt. Not `t.press`: that awaits the handler before time moves, and this client answers in time. */
    press(value: string, user = 'U1') {
      tl.source({ act: 'press', value, user });
      pending.push([...t.prompts.values()].at(-1)!.onAction(value, user));
    },
    file(args: { path: string; comment?: string; title?: string }, callId: string) {
      tl.source({ act: 'file', args, callId });
      // The disk is read at the end of a step, never while time moves: its answer then has one time, whatever it really took.
      pending.push(new Promise((r) => setTimeout(r, STEP)).then(() => sess.sendFile(args, T.CWD, 'tool', callId)));
    },
    card(spec: unknown, callId: string) {
      tl.source({ act: 'card', spec, callId });
      pending.push(sess.postCard(spec as never, callId));
    },
    /** A `!command`, which the edge sends apart from messages. */
    command(raw: string, user = 'U1') {
      tl.source({ act: 'command', raw, user });
      pending.push(sess.command(raw, user));
    },
    /** The harness process ends under the session. */
    crash(message: string) {
      tl.source({ act: 'crash', message });
      t.h.fail(new Error(message));
    },
    /** Everything started has finished. */
    done: () => Promise.all(pending.splice(0)),
  };
}
export type World = Awaited<ReturnType<typeof world>>;
