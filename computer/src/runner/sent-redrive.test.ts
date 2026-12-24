import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { FileLog, Shared } from './api/files.js';
import { CloudError, type CloudApi } from './cloud.js';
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

describe("redriveSent, when a row cannot settle or a copy is not this session's", () => {
  const files: FileLog = { sessionId: 'cs_x', record: () => undefined, find: () => undefined, recent: () => [], started: () => true };
  const copyOf = async (id: string, sessionId?: string, person = {}) => {
    writeFileSync(path.join(cwd, 'f.png'), 'png!');
    const c = await checkAndCopy(path.join(cwd, 'f.png'), cwd, id, '');
    if (!('copy' in c)) throw new Error('no copy');
    await writeMeta(c.copy, { attachmentId: id, eventId: 'ev_A', turnId: 'tu_1', name: 'f.png', mimetype: 'image/png', bytes: 4, sessionId, ...person });
    return c.copy;
  };

  it('keeps the copy when the fail call does not land, and tells the agent nothing yet', async () => {
    const copy = await copyOf('at_4123456789abcdef', 'cs_x');
    const late = vi.fn();
    const api: CloudApi = {
      call: async (method) => {
        if (method === 'GET') return { attachments: [] };
        if (method === 'PUT') throw new CloudError(400, 'invalid_request', 'x');
        return {};
      },
    };
    // A refusal for good fails the row: the copy goes and the agent hears.
    await redriveSent(cwd, files, api, () => {}, late);
    expect(existsSync(copy)).toBe(false);
    expect(late).toHaveBeenCalledWith(expect.stringContaining('f.png, sent before the runner restarted, could not be stored'));
    const kept = await copyOf('at_5123456789abcdef', 'cs_x');
    const meta = JSON.parse(readFileSync(path.join(path.dirname(kept), 'meta.json'), 'utf8'));
    writeFileSync(path.join(path.dirname(kept), 'meta.json'), JSON.stringify({ ...meta, redriven: true }));
    const late2 = vi.fn();
    const down: CloudApi = { call: async (method) => (method === 'GET' ? { attachments: [] } : Promise.reject(new Error('down'))) };
    await redriveSent(cwd, files, down, () => {}, late2);
    expect(existsSync(kept)).toBe(true);
    expect(late2).not.toHaveBeenCalled();
  }, 15_000);

  it("leaves another session's copy alone", async () => {
    const copy = await copyOf('at_6123456789abcdef', 'cs_parent');
    const calls: string[] = [];
    const api: CloudApi = { call: async (method, route) => (calls.push(`${method} ${route}`), method === 'GET' ? { attachments: [] } : {}) };
    await redriveSent(cwd, files, api);
    expect(calls.some((c) => c.includes('at_6123456789abcdef'))).toBe(false);
    expect(existsSync(copy)).toBe(true);
  });

  it('a re-driven copy whose row is stored after all is dropped without failing it or telling the agent', async () => {
    const copy = await copyOf('at_7123456789abcdef', 'cs_x');
    const meta = JSON.parse(readFileSync(path.join(path.dirname(copy), 'meta.json'), 'utf8'));
    writeFileSync(path.join(path.dirname(copy), 'meta.json'), JSON.stringify({ ...meta, redriven: true }));
    const calls: string[] = [];
    const late = vi.fn();
    const api: CloudApi = { call: async (method, route) => (calls.push(`${method} ${route}`), method === 'GET' ? { attachments: [{ id: 'at_7123456789abcdef', state: 'attached' }] } : {}) };
    await redriveSent(cwd, files, api, () => {}, late);
    expect(calls.some((c) => c.includes('at_7123456789abcdef'))).toBe(false);
    expect(late).not.toHaveBeenCalled();
    expect(existsSync(copy)).toBe(false);
  });

  it("a person's Slack file that ends not stored tells the agent nothing: it never sent it", async () => {
    const copy = await copyOf('at_8123456789abcdef', 'cs_x', { author: 'user:usr_ann', external: { surfaceId: 'sf_cccccccccccccccc', url: 'https://acme.slack.com/files/U1/F1/f.png' } });
    const late = vi.fn();
    const api: CloudApi = { call: async (method) => (method === 'GET' ? { attachments: [] } : method === 'PUT' ? { attachment: { state: 'failed', note: 'x' } } : {}) };
    await redriveSent(cwd, files, api, () => {}, late);
    expect(existsSync(copy)).toBe(false);
    expect(late).not.toHaveBeenCalled();
  });

  it("a person's Slack file whose row the list holds is failed when its create fails again", async () => {
    await copyOf('at_9123456789abcdef', 'cs_x', { author: 'user:usr_ann', external: { surfaceId: 'sf_cccccccccccccccc', url: 'https://acme.slack.com/files/U1/F1/f.png' } });
    const calls: string[] = [];
    const api: CloudApi = {
      call: async (method, route) => {
        calls.push(`${method} ${route}`);
        if (method === 'GET') return { attachments: [{ id: 'at_9123456789abcdef', state: 'uploading' }] };
        if (method === 'PUT') throw new CloudError(403, 'forbidden', 'no scope');
        return {};
      },
    };
    await redriveSent(cwd, files, api);
    expect(calls).toContain('POST /sessions/cs_x/attachments/at_9123456789abcdef/fail');
  });

  it('a re-driven copy whose rows list did not load, and whose fail answers 409 (attached already), is dropped and not reported unstored', async () => {
    const copy = await copyOf('at_8a23456789abcdef', 'cs_x');
    const meta = JSON.parse(readFileSync(path.join(path.dirname(copy), 'meta.json'), 'utf8'));
    writeFileSync(path.join(path.dirname(copy), 'meta.json'), JSON.stringify({ ...meta, redriven: true }));
    const late = vi.fn();
    const api: CloudApi = {
      call: async (method) => {
        if (method === 'GET') throw new Error('network');
        throw new CloudError(409, 'invalid_state', 'The attachment is attached.');
      },
    };
    await redriveSent(cwd, files, api, () => {}, late);
    expect(late).not.toHaveBeenCalled();
    expect(existsSync(copy)).toBe(false);
  });
});
