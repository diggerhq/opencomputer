import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { FileLog, Shared } from './api/files.js';
import type { CloudApi } from './cloud.js';
import { checkAndCopy, writeMeta } from './sent-copy.js';
import { redriveSent } from './sent-redrive.js';

const cwd = mkdtempSync(path.join(os.tmpdir(), 'redrive-'));
afterAll(() => rmSync(cwd, { recursive: true, force: true }));
const shared = (id: string): Shared => ({
  eventId: `ev_${id}`,
  turnId: 'tu_1',
  data: { attachment: { id, name: 'f.png', mimetype: 'image/png', bytes: 4, external: null }, caption: null, title: null, alt: null, callId: null, subagentId: null },
});

describe('redriveSent', () => {
  it('uploads a copy left by a stop, then drops it; fails a recent file whose copy is gone and whose row never landed', async () => {
    const A = 'at_0123456789abcdef'; // copy left
    const B = 'at_1123456789abcdef'; // copy gone, row uploading
    const C = 'at_2123456789abcdef'; // copy gone, row ready
    writeFileSync(path.join(cwd, 'f.png'), 'png!');
    const c = await checkAndCopy(path.join(cwd, 'f.png'), cwd, A, '');
    if (!('copy' in c)) throw new Error('no copy');
    await writeMeta(c.copy, { attachmentId: A, eventId: 'ev_A', turnId: 'tu_1', name: 'f.png', mimetype: 'image/png', bytes: 4 });
    const calls: string[] = [];
    const api: CloudApi = {
      call: async (method, route) => {
        calls.push(`${method} ${route}`);
        if (method === 'GET') return { attachments: [{ id: B, state: 'uploading' }, { id: C, state: 'ready' }] };
        if (method === 'PUT') return { attachment: { state: 'ready' } };
        return {};
      },
    };
    const files: FileLog = { sessionId: 'cs_x', record: () => undefined, find: () => undefined, recent: () => [shared(A), shared(B), shared(C)], started: () => true };
    const uploading = vi.fn();
    await redriveSent(cwd, files, api, uploading);
    expect(calls.sort()).toEqual([
      'GET /sessions/cs_x/attachments',
      `POST /sessions/cs_x/attachments/${B}/fail`,
      `PUT /sessions/cs_x/attachments/${A}`,
    ]);
    expect(uploading.mock.calls).toEqual([[1], [-1]]);
    expect(existsSync(path.dirname(c.copy))).toBe(false);
  });

  it('a copy re-driven once already fails its row instead of uploading again', async () => {
    const A = 'at_3123456789abcdef';
    const c = await checkAndCopy(path.join(cwd, 'f.png'), cwd, A, '');
    if (!('copy' in c)) throw new Error('no copy');
    await writeMeta(c.copy, { attachmentId: A, eventId: 'ev_A', turnId: 'tu_1', name: 'f.png', mimetype: 'image/png', bytes: 4 });
    const meta = JSON.parse(readFileSync(path.join(path.dirname(c.copy), 'meta.json'), 'utf8'));
    writeFileSync(path.join(path.dirname(c.copy), 'meta.json'), JSON.stringify({ ...meta, redriven: true }));
    const calls: string[] = [];
    const api: CloudApi = { call: async (method, route) => (calls.push(`${method} ${route}`), method === 'GET' ? { attachments: [] } : {}) };
    const files: FileLog = { sessionId: 'cs_x', record: () => undefined, find: () => undefined, recent: () => [], started: () => true };
    await redriveSent(cwd, files, api);
    expect(calls).toContain(`POST /sessions/cs_x/attachments/${A}/fail`);
    expect(calls.some((c) => c.startsWith('PUT'))).toBe(false);
  });
});
