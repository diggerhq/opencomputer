import net from 'node:net';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { mintId } from '../session-ids.js';
import { dispatch, type WriteHandlers } from './read-methods.js';
import { dialApi, serveApi } from './socket.js';
import { ANN, ANN_CTX, openLog, tempSession, turn } from './testing.js';
import type { Writer } from './writer.js';

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const TOKEN = 'secret-token';

/** A SessionLog served on a socket; `turns.send` records a queued turn (two events). */
async function served(extra: WriteHandlers = {}) {
  const t = tempSession();
  const log = await openLog(t.file, t.sessionId);
  const writer: Writer = {
    sessionId: t.sessionId,
    call: dispatch(log, {
      'turns.send': (p, ctx) => {
        const turnId = mintId('tn');
        log.append('message.received', { input: p.input, ifBusy: 'queue', delivery: 'queued', interruptedTurnIds: [], declinedAskIds: [], attachments: [], surfaceId: null }, { turnId, actor: ctx.actor });
        const e = log.append('turn.queued', { position: 1, trigger: 'message', subagentId: null }, { turnId, actor: ctx.actor });
        return { result: { turn: log.fold.turn(turnId), delivery: 'queued', duplicate: false, seq: e.seq } };
      },
      ...extra,
    }),
    subscribe: (o) => log.subscribe(o),
  };
  const sock = path.join(t.dir, 'x.api.sock');
  const server = await serveApi(sock, writer, { token: TOKEN });
  cleanups.push(t.cleanup, () => log.release(), () => server.close());
  return { log, sid: t.sessionId, sock, server };
}


const until = async (ok: () => boolean, ms = 2000) => {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
};

describe('serveApi / dialApi', () => {

  it('closes a connection with a wrong token or another first frame', async () => {
    const { sid, sock } = await served();
    const bad = await dialApi(sock, 'wrong');
    const out = await bad.call('sessions.get', { sessionId: sid }, ANN_CTX);
    expect(out.error).toMatchObject({ code: 'unavailable', status: 503, retryable: true });
    await bad.closed;
    const raw = net.connect(sock);
    raw.write(`${JSON.stringify({ t: 'call', id: '1', method: 'sessions.get', params: { sessionId: sid }, actor: ANN, member: 'usr_ann' })}\n`);
    await new Promise((r) => raw.on('close', r));
  });

  it('on the wire: attached before replayed events, and a write\'s result before the events it caused', async () => {
    const { log, sid, sock } = await served();
    turn(log);
    const raw = net.connect(sock);
    cleanups.push(() => raw.destroy());
    const seen: string[] = [];
    let buf = '';
    raw.on('data', (d) => {
      buf += d.toString();
      for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
        const m = JSON.parse(buf.slice(0, i));
        buf = buf.slice(i + 1);
        seen.push(m.t === 'event' ? `event:${m.event.seq}` : `${m.t}:${m.id}`);
      }
    });
    const send = (m: unknown) => raw.write(`${JSON.stringify(m)}\n`);
    send({ t: 'hello', token: TOKEN });
    send({ t: 'subscribe', id: 's', after: 2, deltas: false });
    await until(() => seen.length === 3);
    send({ t: 'call', id: 'w', method: 'turns.send', params: { sessionId: sid, input: 'hi' }, actor: ANN, member: 'usr_ann' });
    await until(() => seen.length === 6);
    expect(seen).toEqual(['result:s', 'event:3', 'event:4', 'result:w', 'event:5', 'event:6']);
    // A write sent while replay is due holds the replay too: its result first, then everything in order.
    send({ t: 'call', id: 'w2', method: 'turns.send', params: { sessionId: sid, input: 'again' }, actor: ANN, member: 'usr_ann' });
    await until(() => seen.length === 9);
    expect(seen.slice(6)).toEqual(['result:w2', 'event:7', 'event:8']);
  });
});
