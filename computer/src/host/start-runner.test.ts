import net from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { send } from '../ipc.js';
import type { SessionSpec } from '../protocol.js';
import { createTelemetry } from '../telemetry/emitter.js';
import type { SandboxStarts, Started } from './sandbox/start.js';
import { storageNames } from '../workspaces/clones.js';
import { type StartDeps, runnerStarts } from './start-runner.js';

const owner = { id: 'usr_pat', dir: 'pat', gitName: 'Pat', gitEmail: 'pat@example.com' };
const S = 'cs_0000000000000001';
const OTHER = 'cs_0000000000000009';
const thread = (key: string, sessionId: string): SessionSpec => ({
  sessionId, storage: storageNames({ key }), owner, title: 't', mode: 'default',
  origin: { type: 'slack', slack: { teamId: 'T1', channelId: 'C1', channelName: null, threadTs: '1.1', url: null } },
  delivery: { generation: 1, mode: 'slack', team: 'T1', channel: 'C1', threadTs: '1.1', buttonAddress: key },
});
const spec = thread('C1:1.1', S);
const record = { id: 'aaaaaaaaaaaaaaaa', person: 'pat', key: 'C1:1.1', sessionId: S, createdAt: '', usedAt: '' };

/** A host whose sandbox start hands back `sock`; `log` says what was done with it. */
function rig(sock: net.Socket) {
  const log: string[] = [];
  const started: Started = { record, run: '/run/sp/sandbox/a', sock, session: spec, resumed: false, abandon: async () => void log.push('abandoned') };
  const sandbox: SandboxStarts = { start: async () => started };
  const d = {
    tm: createTelemetry({ service: 'host', version: 'v', region: 'r', send: () => {} }),
    sandbox,
    serveTokens: () => ({ close: () => void log.push('tokens closed') }),
    creds: () => undefined, models: { up: true, forRunner: () => undefined },
    register: () => void log.push('registered'), closed: () => void log.push('closed'), message: (_r: unknown, m: { t: string }) => void log.push(`message ${m.t}`), exit: () => void log.push('exit sent'),
    stopSandbox: async (id: string) => void log.push(`stopped ${id}`),
  } as unknown as StartDeps;
  return { log, start: () => runnerStarts(d).startRunner(spec, {}),
    /** Host restart: the runner found in the record's container (sandbox/sweep.ts). */
    takeBack: (s: net.Socket) => runnerStarts({ ...d, exit: (x: net.Socket) => (log.push('exit sent'), x.destroy()) } as StartDeps).adopt(record.id, s, { verify: true, sandbox: { record: { ...record, repos: {} }, run: '/run/sp/sandbox/a' } }) };
}

/** A connected pair: the host's end, and the runner's to write its first message on. */
async function pair(): Promise<{ host: net.Socket; runner: net.Socket; close(): void }> {
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'adopt-')), 's');
  const server = net.createServer();
  await new Promise<void>((ok) => server.listen(file, ok));
  const runner = new Promise<net.Socket>((ok) => server.once('connection', ok));
  const host = net.connect(file);
  return { host, runner: await runner, close: () => (host.destroy(), server.close()) };
}

describe('a sandboxed start that is not taken on', () => {
  it('a runner that reports another thread once it was taken on is not asked to go: its socket is destroyed and its container stopped', async () => {
    const p = await pair();
    const t = rig(p.host);
    await t.start();
    send(p.runner, { t: 'report', report: { sessionId: S, status: 'idle', forkPath: '/workspace' } });
    send(p.runner, { t: 'report', report: { sessionId: OTHER, status: 'idle', forkPath: '/workspace' } });
    send(p.runner, { t: 'token', id: 'x' }); // what it sends after is never read
    await new Promise((r) => p.host.once('close', r));
    await new Promise((r) => setImmediate(r));
    expect(p.host.destroyed).toBe(true);
    expect(t.log).toEqual(['registered', 'message report', `stopped ${record.id}`, 'tokens closed', 'closed']);
    p.close();
  });
});

describe('a container found running after a host restart', () => {
  const report = (sessionId: string) => ({ t: 'report', report: { sessionId, status: 'idle', forkPath: '/workspace' } });

  it('is not taken back when it reports another thread, or says it is a spare: it is told to go', async () => {
    for (const first of [report(OTHER), { t: 'spare', spare: { state: 'parked' } }]) {
      const p = await pair();
      const t = rig(p.host);
      send(p.runner, first);
      await expect(t.takeBack(p.host)).rejects.toThrow(/it reports cs_0000000000000009, not its record's cs_0000000000000001|it says it is a spare/); // at once, not at the adoption timeout
      await new Promise((r) => p.host.once('close', r));
      expect(t.log).toEqual([`stopped ${record.id}`, 'tokens closed']);
      p.close();
    }
  });
});

// Outside containers a runner's own report is all that names its session: what it says must not get it a token before the host agrees.
describe('the token socket of a runner found outside a container', () => {
  const report = (sessionId: string) => ({ t: 'report', report: { sessionId, status: 'busy' }, writes: 'cs_0123456789abcdef' });
  function found(sock: net.Socket, refuse?: string) {
    let session: () => string | undefined = () => undefined;
    const d = {
      tm: createTelemetry({ service: 'host', version: 'v', region: 'r', send: () => {} }),
      serveTokens: (_run: string, _id: string, s: typeof session) => ((session = s), { close: () => {} }),
      creds: () => undefined, models: { up: true, forRunner: () => undefined },
      register: () => refuse, closed: () => {}, message: () => {}, exit: () => {},
    } as unknown as StartDeps;
    return { adopted: runnerStarts(d).adopt('b', sock, { verify: true }), token: () => session() };
  }

  it('names no session before its report, nor after the host refused it, though its connection is still open', async () => {
    const p = await pair();
    const t = found(p.host, 'it is not the writer');
    expect(t.token).toThrow(/serves no session/);
    send(p.runner, report(OTHER));
    await expect(t.adopted).rejects.toThrow(/not the writer/);
    expect(p.host.destroyed).toBe(false);
    expect(t.token).toThrow(/serves no session/);
    p.close();
  });

  it('names its session once taken on, and none once it reports another', async () => {
    const p = await pair();
    const t = found(p.host);
    send(p.runner, report(S));
    await t.adopted;
    expect(t.token()).toBe(S);
    send(p.runner, report(OTHER));
    await expect.poll(() => { try { return t.token(); } catch { return 'none'; } }).toBe('none');
    p.close();
  });
});
