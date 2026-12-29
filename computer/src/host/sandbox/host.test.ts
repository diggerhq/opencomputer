// What host.ts itself decides and no part of it can: which folder's repositories and which folder's session a published
// bot's token socket is bound to. A socket bound to another folder's passes every test of the parts.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
import type { SandboxHostDeps } from './host.js';
import type { SandboxRecord } from './records.js';

// Nothing is run: no container is there (every command fails), and a helper is only started.
vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  execFile: (_cmd: string, _args: string[], _o: unknown, done: (e: Error, out: string, err: string) => void) => (setImmediate(() => done(new Error('not run'), '', '')), {}),
  spawn: () => Object.assign(new EventEmitter(), { kill: () => true }),
}));

// HOST_DATA is read when protocol.ts loads, so SP_DATA must be set first.
const data = mkdtempSync(path.join(os.tmpdir(), 'sp-host-'));
process.env.SP_DATA = data;
process.env.SP_DEFINITION = path.join(data, 'acme.json');
writeFileSync(process.env.SP_DEFINITION, JSON.stringify({ repos: [{ name: 'secret', remote: 'https://github.com/acme/secret' }] }));
const { saveBotList } = await import('../../workspaces/bot-definition.js');
const { sandboxHost } = await import('./host.js');
afterAll(() => rmSync(data, { recursive: true, force: true }));

const [ONE, TWO] = ['bot-cs_aaaaaaaaaaaaaaaa', 'bot-cs_bbbbbbbbbbbbbbbb'];
const at = '2026-12-29T00:00:00.000Z';
const records: SandboxRecord[] = [
  { id: '00000000000000aa', person: ONE, key: 'k1', sessionId: 'cs_0000000000000001', createdAt: at, usedAt: at },
  { id: '00000000000000bb', person: TWO, key: 'k2', sessionId: 'cs_0000000000000002', createdAt: at, usedAt: at },
  { id: '00000000000000cc', person: 'slack-U1', key: 'k3', sessionId: 'cs_0000000000000003', createdAt: at, usedAt: '2026-12-29T01:00:00.000Z' },
];

it("binds each bot's token socket to that bot's repositories on GitHub and a live session of that bot", async () => {
  const state = path.join(data, 'state', 'sandboxes');
  mkdirSync(state, { recursive: true });
  for (const r of records) writeFileSync(path.join(state, `${r.id}.json`), JSON.stringify(r));
  const list = (name: string, ...more: string[]) => ({ revision: 1, removing: [], repos: [`https://github.com/acme/${name}`, ...more].map((remote, i) => ({ name: `${name}-${i}`, remote, clone: 'lazy' as const })) });
  saveBotList(ONE, list('one', 'https://gitlab.example/acme/secret.git'));
  saveBotList(TWO, list('two'));

  const run = mkdtempSync(path.join(data, 'r-'));
  const sockets = new Map<string, { allowed: () => string[]; session: () => string | undefined }>();
  const [running, starting] = [new Set<string>(), new Set<string>()];
  const host = sandboxHost({
    env: { SP_RUNNER_USER: os.userInfo().username }, image: 'img', abi: '1', systemdRun: 'sp', run, data, root: data, version: 'v', modelSocket: '/m',
    tm: { emit() {}, start: () => ({ end() {} }) } as unknown as SandboxHostDeps['tm'],
    models: {} as SandboxHostDeps['models'],
    mint: async () => undefined, serveTokens: () => ({ close() {} }), serveHelper: () => net.createServer(), adopt: async () => {}, unpreview() {},
    serveBotHelper(socket, allowed, session) {
      sockets.set(path.basename(path.dirname(socket)), { allowed, session });
      return net.createServer().listen(socket);
    },
    running: (id) => running.has(id), starting: (s) => starting.has(s),
  });
  // A `/files` script of a stopped thread runs in a helper on its folder.
  for (const r of records) await host.files({ id: r.id, person: r.person, workspace: '/w', running: false }).spawn(['/bin/sh', '-c', 'true'], { write: false } as never);

  expect([...sockets.keys()].sort()).toEqual([ONE, TWO]);
  const [one, two] = [sockets.get(ONE)!, sockets.get(TWO)!];
  expect(one.allowed()).toEqual(['acme/one']);
  expect(two.allowed()).toEqual(['acme/two']);
  // No runner of either: nobody to ask in the name of, though both have a record and a person's thread runs.
  running.add(records[2]!.id);
  expect([one.session(), two.session()]).toEqual([undefined, undefined]);
  running.add(records[0]!.id);
  expect([one.session(), two.session()]).toEqual([records[0]!.sessionId, undefined]);
  starting.add(records[1]!.sessionId!);
  expect([one.session(), two.session()]).toEqual([records[0]!.sessionId, records[1]!.sessionId]);
});
