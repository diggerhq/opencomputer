import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { type CloudApi, CloudError } from './cloud.js';
import { uploadToStore } from './store-upload.js';

const dir = mkdtempSync(path.join(os.tmpdir(), 'store-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const copy = path.join(dir, 'f.png');
writeFileSync(copy, 'png!');
const meta = { attachmentId: 'at_0123456789abcdef', eventId: 'ev_1', turnId: 'tu_1', name: 'f.png', mimetype: 'image/png', bytes: 4 };
const sleep = async () => {};

function fakeApi(put: (n: number) => unknown, post: (route: string, n: number) => unknown = () => ({})) {
  const calls: { method: string; route: string; body?: any }[] = [];
  let puts = 0;
  let posts = 0;
  const api: CloudApi = {
    call: async (method, route, o) => {
      const r0 = route.replace('/sessions/cs_x/attachments/at_0123456789abcdef', '');
      calls.push({ method, route: r0, body: o?.body });
      const r = method === 'PUT' ? put(puts++) : post(r0, posts++);
      if (r instanceof Error) throw r;
      return r;
    },
  };
  return { api, calls };
}

describe('uploadToStore', () => {
  it('tries three times, then fails the row with the reason', async () => {
    const { api, calls } = fakeApi(() => new CloudError(503, 'unavailable', 'down'));
    expect(await uploadToStore(api, 'cs_x', meta, copy, { sleep })).toEqual({ ok: false, reason: 'down', rowFailed: true });
    expect(calls.map((c) => `${c.method} ${c.route}`)).toEqual(['PUT ', 'PUT ', 'PUT ', 'POST /fail']);
    expect(calls[3].body).toEqual({ reason: 'down', name: 'f.png', mimetype: 'image/png', bytes: 4, eventId: 'ev_1', turnId: 'tu_1' });
  });
});
