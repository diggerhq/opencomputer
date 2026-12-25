import { execFile } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { serveFiles } from './send-file-socket.js';
import type { FileLog, Shared } from './api/files.js';
import type { CloudApi } from './cloud.js';
import { checkSendable, type FileUpload, fileSender, kindOf, mimeOf, type Posted, sendFileTool } from './send-file.js';

const run = promisify(execFile);
const BIN = path.resolve(import.meta.dirname, '../../bin/calvin-send-file');

describe('calvin-send-file', () => {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'sf-ws-'));
  const sub = path.join(cwd, 'out');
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

  it('posts a file named relative to the script’s directory; the loose words are the comment', async () => {
    mkdirSync(sub, { recursive: true });
    writeFileSync(path.join(sub, 'shot.png'), 'png');
    const { stdout } = await cli(['shot.png', 'the', 'new', '--title', 'Setup', 'page'], sub);
    expect(stdout).toBe('Sent shot.png. Slack: shown.\n');
    expect(uploads.at(-1)).toMatchObject({ filename: 'shot.png', comment: 'the new page', title: 'Setup', bytes: 3 });
    // Uploaded from the copy under `.sent/<id>/`.
    expect(uploads.at(-1)!.path).toMatch(/\/\.sent\/at_[0-9a-z]{16}\/shot\.png$/);
    await vi.waitFor(() => expect(posted.at(-1)).toEqual({ kind: 'image', bytes: 3, source: 'script', ms: expect.any(Number), steps: { copy: expect.any(Number), slack: expect.any(Number) } }));
  });

  it('answers with the reason when the read itself fails, instead of leaving the script waiting', async () => {
    writeFileSync(path.join(cwd, 'noperm.png'), 'png');
    chmodSync(path.join(cwd, 'noperm.png'), 0);
    await expect(cli(['noperm.png'])).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('EACCES') });
    await expect(cli(['shot.png', '--title'])).rejects.toMatchObject({ stderr: expect.stringContaining('--title needs a value') });
  });

  it('classifies what was posted by its extension', () => {
    expect(['a.PNG', 'b.mp4', 'c.pdf', 'd.log', 'e.bin'].map(kindOf)).toEqual(['image', 'video', 'pdf', 'text', 'other']);
  });

  it('refuses what the tool refuses, and exits 1 with the reason', async () => {
    const n = uploads.length;
    await expect(cli(['/etc/hostname'])).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('only files inside the workspace') });
    await expect(cli(['secret.txt'])).rejects.toMatchObject({ stderr: expect.stringContaining('secret $TOKEN') });
    expect(uploads.length).toBe(n);
  });

  it('sends a file a person attached: the attachments directory is a root beside the workspace and the temp directory', async () => {
    // Outside both other roots, as the home volume is.
    const outside = mkdtempSync(path.resolve(import.meta.dirname, '../../node_modules/.sf-att-'));
    try {
      const file = path.join(outside, 'attachments', 'k', 'at_1-spec.pdf');
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, 'pdf');
      writeFileSync(path.join(outside, 'beside.txt'), 'x');
      await expect(checkSendable(cwd, file, path.join(outside, 'attachments'))).resolves.toMatchObject({ size: 3 });
      await expect(checkSendable(cwd, path.join(outside, 'beside.txt'), path.join(outside, 'attachments'))).rejects.toThrow('only files inside the workspace');
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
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

  it('is an error, and keeps nothing, when no surface can show the file', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'sf-none-'));
    try {
      writeFileSync(path.join(dir, 'chart.png'), 'png!');
      // The log refuses the record and there is no Slack thread.
      const send = fileSender({ cwd: dir, log: () => ({ sessionId: 'cs_x', record: () => undefined, find: () => undefined, recent: () => [], started: () => true }) });
      expect(await send({ path: 'chart.png' })).toEqual({ ok: false, text: "could not send chart.png: the session's log did not record it, and there is no Slack thread" });
      expect(readdirSync(path.join(dir, '.sent')).filter((n) => n !== '.gitignore')).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('records the size of the copy, and builds Slack’s upload from the record', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'sf-size-'));
    try {
      writeFileSync(path.join(dir, 'log.txt'), 'abc');
      const recorded: Shared[] = [];
      const files: FileLog = {
        sessionId: 'cs_x',
        record: (d) => (recorded.push({ eventId: 'ev_1', turnId: 'tu_1', data: { ...d, caption: '[redacted]', subagentId: null } }), recorded.at(-1)),
        find: () => undefined,
        recent: () => [],
        started: () => true,
      };
      const uploads: FileUpload[] = [];
      const send = fileSender({ cwd: dir, slack: async (f) => void uploads.push(f), log: () => files });
      expect((await send({ path: 'log.txt', comment: 'secret-ish' })).ok).toBe(true);
      expect(recorded[0].data.attachment.bytes).toBe(3);
      expect(uploads[0].bytes).toBe(3);
      expect(uploads[0].shared?.caption).toBe('[redacted]');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('names a file’s media type by its extension', () => {
    expect(['a.PNG', 'b.pdf', 'c.bin'].map(mimeOf)).toEqual(['image/png', 'application/pdf', 'application/octet-stream']);
  });

  it('describes itself for every surface, and as the only way to hand over a file', () => {
    const { description } = sendFileTool(fileSender({ cwd: os.tmpdir() }));
    expect(description).not.toMatch(/Slack/);
    expect(description).toMatch(/appears in the conversation below what you wrote before it, wherever the person reads it/);
    expect(description).toMatch(/never upload a file or its contents to an outside host \(tmpfiles\.org/);
  });

  it('says where it works when not in a session', async () => {
    await expect(run(BIN, ['x.png'], { env: { ...process.env, SP_FILES_SOCKET: '' } })).rejects.toMatchObject({
      stderr: expect.stringContaining('inside a Calvin session'),
    });
  });
});
