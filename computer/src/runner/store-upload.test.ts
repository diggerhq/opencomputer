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

function fakeApi(put: (n: number) => unknown) {
  const calls: { method: string; route: string; body?: any }[] = [];
  let puts = 0;
  const api: CloudApi = {
    call: async (method, route, o) => {
      calls.push({ method, route: route.replace('/sessions/cs_x/attachments/at_0123456789abcdef', ''), body: o?.body });
      if (method === 'PUT') {
        const r = put(puts++);
        if (r instanceof Error) throw r;
        return r;
      }
      return {};
    },
  };
  return { api, calls };
}
const uploading = { attachment: { state: 'uploading' }, upload: { url: 'https://s/put', method: 'PUT', headers: { 'x-a': '1' } } };

describe('uploadToStore', () => {
  it('makes the row, puts the bytes from the copy and completes, timing each', async () => {
    const { api, calls } = fakeApi(() => uploading);
    let sent = 0;
    const fetch = (async (_u: string, init: any) => ((sent = (await new Response(init.body).arrayBuffer()).byteLength), new Response(null))) as any;
    const o = await uploadToStore(api, 'cs_x', meta, copy, { fetch, sleep });
    expect(o).toEqual({ ok: true, ms: { create: expect.any(Number), bytes: expect.any(Number), complete: expect.any(Number) } });
    expect(sent).toBe(4);
    expect(calls.map((c) => `${c.method} ${c.route}`)).toEqual(['PUT ', 'POST /complete']);
    expect(calls[0].body).toEqual({ name: 'f.png', mimetype: 'image/png', bytes: 4, eventId: 'ev_1', turnId: 'tu_1' });
  });

  it('a row already stored costs one call', async () => {
    const { api, calls } = fakeApi(() => ({ attachment: { state: 'ready' } }));
    expect((await uploadToStore(api, 'cs_x', meta, copy, { sleep })).ok).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it('tries three times, then fails the row with the reason', async () => {
    const { api, calls } = fakeApi(() => new CloudError(503, 'unavailable', 'down'));
    expect(await uploadToStore(api, 'cs_x', meta, copy, { sleep })).toEqual({ ok: false, reason: 'down' });
    expect(calls.map((c) => `${c.method} ${c.route}`)).toEqual(['PUT ', 'PUT ', 'PUT ', 'POST /fail']);
    expect(calls[3].body).toEqual({ reason: 'down', name: 'f.png', mimetype: 'image/png', bytes: 4, eventId: 'ev_1', turnId: 'tu_1' });
  });

  it('a quota refusal is not retried, and says which limit', async () => {
    const { api, calls } = fakeApi(() => new CloudError(429, 'attachment_quota', "The session's attachments are at their limit."));
    expect(await uploadToStore(api, 'cs_x', meta, copy, { sleep })).toMatchObject({ ok: false, quota: "this session's 5 GiB is used" });
    expect(calls.map((c) => c.method)).toEqual(['PUT', 'POST']);
  });

  it('a copy gone fails the row without calling the store', async () => {
    const { api, calls } = fakeApi(() => uploading);
    expect(await uploadToStore(api, 'cs_x', meta, path.join(dir, 'gone.png'), { sleep })).toMatchObject({ ok: false, reason: 'the copy of the file to upload is gone' });
    expect(calls.map((c) => c.route)).toEqual(['/fail']);
  });
});
