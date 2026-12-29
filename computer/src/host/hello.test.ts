// What a host says it can do, read from the host itself: main.ts runs on import, so it is started, against a gateway
// that only listens. `published-bots` is a promise about containers; said by any other host, a bot's session would run
// beside people's with nothing between them.
import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import type { HostToGateway } from '../gateway-protocol.js';

const undo: (() => unknown)[] = [];
afterEach(async () => {
  for (const f of undo.splice(0).reverse()) await f();
});

/** The first frame of a host started with this SP_LAUNCH; its output when it exits without one. */
async function hello(launch: string) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'hello-'));
  undo.push(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, 'run', 'helper'), { recursive: true }); // deploy/vm/sp-host.sh makes it
  const gateway = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  undo.push(() => gateway.close());
  await once(gateway, 'listening');
  const { port } = gateway.address() as AddressInfo;
  // An empty PATH: it finds no podman, sudo or systemd-run, so it touches nothing of this machine.
  const env = {
    PATH: path.join(root, 'none'), HOME: root, SP_DATA: path.join(root, 'data'), SP_RUN: path.join(root, 'run'), SP_POOL_SIZE: '0', SP_VERSION: 'test', SP_LAUNCH: launch,
    SP_GATEWAY_URL: `ws://127.0.0.1:${port}/host`, SP_HOST_TOKEN: 'none', SP_HOST_ID: 'test',
    ...(launch === 'podman' && { SP_RUNNER_USER: os.userInfo().username, SP_IMAGE: 'none', SP_IMAGE_ABI: '1' }),
  };
  const host: ChildProcess = spawn(process.execPath, ['--import', 'tsx', path.join(import.meta.dirname, 'main.ts')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = new Promise<void>((r) => host.once('close', () => r()));
  undo.push(() => (host.kill('SIGKILL'), exited));
  let said = '';
  for (const out of [host.stdout, host.stderr]) out?.on('data', (d) => (said += d));
  return new Promise<HostToGateway>((resolve, reject) => {
    gateway.once('connection', (c) => c.once('message', (d) => resolve(JSON.parse(String(d)))));
    void exited.then(() => reject(new Error(`the host exited before its hello:\n${said}`)));
  });
}

it.each([['podman', true], ['systemd', false], ['detached', false]])('a host started with SP_LAUNCH=%s says it runs published bots: %s', async (launch, says) => {
  const first = await hello(launch);
  expect(first).toMatchObject({ t: 'hello', features: expect.arrayContaining(['typed-input']) });
  expect(first.t === 'hello' && first.features?.includes('published-bots')).toBe(says);
}, 30_000);
