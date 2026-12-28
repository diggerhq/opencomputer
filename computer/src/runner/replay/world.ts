// The world a fixture is recorded in and replayed in (design 029, S2): a
// Session over a scripted harness and a scripted Slack client, its journal
// open beside it, on fake timers from one fixed instant. Everything done to
// the session goes through here, so the timeline holds it at its source.
// Imported by *.test.ts only, after their mocks.

import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { vi } from 'vitest';
import { openLog, tempSession } from '../../api/testing.js';
import type { GateKind, HarnessEvent } from '../harness/types.js';
import type { SessionApiOptions } from '../api/api.js';
import type { Script } from './record.js';

export const T0 = Date.parse('2026-10-26T00:00:00Z');
/** The Slack surface its messages come from. */
const SURFACE = 'sf_cccccccccccccccc';
const OWNER = { slackUserId: 'U1', userId: 'usr_ann', name: 'Ann', dir: 'u1', gitName: 'Ann', gitEmail: 'ann@x' };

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
  const tl = new R.Timeline(T0);
  const t = T.fakeSession([], { kind: o.kind, fresh: o.fresh, slack: R.recordingSlack(tl, o.script) });
  const sess = t.sess;
  writeFileSync(path.join(T.CWD, 'chart.png'), Buffer.from('89504e470d0a1a0a', 'hex'));
  const tmp = tempSession();
  const log = await openLog(tmp.file, tmp.sessionId);
  // As main.ts hands a Slack message to the session: with who sent it, its turn and its surface.
  const slack: SessionApiOptions['slack'] = (text, m, from) =>
    sess.send(text, m.userId, [], m.mentioned && m.mentionedInline ? 'inline' : m.mentioned, from, m.userId === OWNER.slackUserId ? 'owner' : 'driver');
  const api = new SessionApi(log, sess, { owner: OWNER, slack, suspend: () => {} });
  const sub = log.subscribe({ deltas: true, onEvent: tl.event, onDelta: tl.delta, onDetached: () => {} });
  if ('error' in sub) throw new Error(sub.error.message);
  const pending: Promise<unknown>[] = [];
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
    /** A person's Slack message, by the call the platform makes for one; settled by `done()`. */
    send(text: string, user = 'U1', mentioned: boolean | 'inline' = true) {
      tl.source({ act: 'send', text, user, mentioned });
      const actor = user === OWNER.slackUserId ? { id: OWNER.userId, name: OWNER.name } : { id: user, name: user };
      const turn = { userId: user, ts: '1.1', mentioned: !!mentioned, mentionedInline: mentioned === 'inline' };
      const sent = api.call('turns.send', { sessionId: tmp.sessionId, input: text, slack: turn }, { actor: { ...actor, via: 'slack', client: null }, member: actor.id, surfaceId: SURFACE });
      pending.push(sent.then((r) => r.error && Promise.reject(new Error(r.error.message))));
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
