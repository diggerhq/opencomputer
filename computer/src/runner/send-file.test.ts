import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { serveFiles } from './send-file-socket.js';
import type { FileLog, Shared } from './api/files.js';
import type { CloudApi } from './cloud.js';
import { type FileUpload, fileSender, type Posted } from './send-file.js';

const run = promisify(execFile);
const BIN = path.resolve(import.meta.dirname, '../../bin/calvin-send-file');

describe('calvin-send-file', () => {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'sf-ws-'));
  writeFileSync(path.join(cwd, 'secret.txt'), 'token=hunter2');
  const uploads: FileUpload[] = [];
  const posted: Posted[] = [];
  const leaks = { foundIn: (b: Buffer) => (b.includes('hunter2') ? 'TOKEN' : undefined), longest: () => 7 };
  const send = fileSender({ cwd, slack: async (f) => void uploads.push(f), leaks: () => leaks, posted: (p) => posted.push(p) });
  const run_ = mkdtempSync(path.join(os.tmpdir(), 'sf-run-'));
  const socket = path.join(run_, 'r.files');
  const server = serveFiles(socket, send);
  afterAll(() => {
    server.close();
    for (const d of [cwd, run_]) rmSync(d, { recursive: true, force: true });
  });
  const cli = (args: string[], dir = cwd) => run(BIN, args, { cwd: dir, env: { ...process.env, SP_FILES_SOCKET: socket } });

  it('refuses what the tool refuses, and exits 1 with the reason', async () => {
    const n = uploads.length;
    await expect(cli(['/etc/hostname'])).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('only files inside the workspace') });
    await expect(cli(['secret.txt'])).rejects.toMatchObject({ stderr: expect.stringContaining('secret $TOKEN') });
    expect(uploads.length).toBe(n);
  });

  it('records the file before any upload, uploads the store and Slack from the copy, and answers per surface', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'sf-app-'));
    try {
      writeFileSync(path.join(dir, 'chart.png'), 'png!');
      const order: string[] = [];
      const recorded: Shared[] = [];
      const files: FileLog = {
        sessionId: 'cs_x',
        record: (d) => (order.push('recorded'), recorded.push({ eventId: 'ev_1', turnId: 'tu_1', data: { ...d, subagentId: null } }), recorded.at(-1)),
        find: (id) => recorded.find((r) => r.data.callId === id),
        recent: () => [],
        started: () => true,
      };
      const calls: string[] = [];
      const api: CloudApi = {
        call: async (method, route) => {
          calls.push(`${method} ${route.replace(/at_[0-9a-z]+/, 'at_*')}`);
          return method === 'PUT' ? { attachment: { state: 'uploading' }, upload: { url: 'https://store/put', method: 'PUT', headers: {} } } : {};
        },
      };
      let release = () => {};
      const gate = new Promise<void>((r) => (release = r));
      const fetched = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => (order.push('store bytes'), await gate, new Response(null, { status: 200 })));
      let running = 0;
      const send = fileSender({ cwd: dir, slack: async () => void order.push('slack'), log: () => files, api: () => api, uploading: (d) => (running += d) });
      const r = await send({ path: 'chart.png', comment: 'The chart.' }, dir, 'tool', 'tc_1');
      // Small: the answer waits for the primary surface (Slack, when connected) alone.
      expect(r).toEqual({ ok: true, text: 'Sent chart.png. Slack: shown. App: uploading.' });
      release();
      expect(order[0]).toBe('recorded');
      expect(recorded[0].data).toMatchObject({ attachment: { name: 'chart.png', mimetype: 'image/png', bytes: 4, external: null }, caption: 'The chart.', callId: 'tc_1' });
      await vi.waitFor(() => expect(running).toBe(0));
      expect(calls).toEqual(['PUT /sessions/cs_x/attachments/at_*', 'POST /sessions/cs_x/attachments/at_*/complete']);
      expect(fetched).toHaveBeenCalledTimes(1);
      // A retried call shares nothing new.
      expect(await send({ path: 'chart.png' }, dir, 'tool', 'tc_1')).toEqual({ ok: true, text: 'Sent chart.png; this call shared it already.' });
      expect(recorded).toHaveLength(1);
      fetched.mockRestore();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a secret in the comment before anything is recorded or copied', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'sf-leak-'));
    try {
      writeFileSync(path.join(dir, 'ok.txt'), 'fine');
      const record = vi.fn();
      const send = fileSender({ cwd: dir, log: () => ({ sessionId: 'cs_x', record, find: () => undefined, recent: () => [], started: () => true }), leaks: () => leaks });
      expect(await send({ path: 'ok.txt', comment: 'token hunter2' })).toEqual({ ok: false, text: 'the file contains the value of the secret $TOKEN; not posted' });
      expect(record).not.toHaveBeenCalled();
      expect(existsSync(path.join(dir, '.sent'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
