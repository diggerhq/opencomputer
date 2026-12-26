import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { type CloudApi, CloudError } from './cloud.js';
import { failRow, uploadToStore } from './store-upload.js';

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
      const r0 = route.replace('/attachments/at_0123456789abcdef', '');
      calls.push({ method, route: r0, body: o?.body });
      const r = method === 'PUT' ? put(puts++) : post(r0, posts++);
      if (r instanceof Error) throw r;
      return r;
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
    expect(calls[0].body).toEqual({ sessionId: 'cs_x', name: 'f.png', mimetype: 'image/png', bytes: 4, eventId: 'ev_1', turnId: 'tu_1' });
  });

  it('a row already stored costs one call', async () => {
    const { api, calls } = fakeApi(() => ({ attachment: { state: 'ready' } }));
    expect((await uploadToStore(api, 'cs_x', meta, copy, { sleep })).ok).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it('tries three times, then fails the row with the reason', async () => {
    const { api, calls } = fakeApi(() => new CloudError(503, 'unavailable', 'down'));
    expect(await uploadToStore(api, 'cs_x', meta, copy, { sleep })).toEqual({ ok: false, reason: 'down', rowFailed: true });
    expect(calls.map((c) => `${c.method} ${c.route}`)).toEqual(['PUT ', 'PUT ', 'PUT ', 'POST /fail']);
    expect(calls[3].body).toEqual({ sessionId: 'cs_x', reason: 'down', name: 'f.png', mimetype: 'image/png', bytes: 4, eventId: 'ev_1', turnId: 'tu_1' });
  });

  it('a quota refusal is not retried, and says which limit', async () => {
    const { api, calls } = fakeApi(() => new CloudError(429, 'attachment_quota', "The session's attachments are at their limit.", undefined, { error: { limit: 'session' } }));
    expect(await uploadToStore(api, 'cs_x', meta, copy, { sleep })).toMatchObject({ ok: false, quota: "this session's 5 GiB is used", rowFailed: true });
    expect(calls.map((c) => c.method)).toEqual(['PUT', 'POST']);
    const org = fakeApi(() => new CloudError(429, 'attachment_quota', 'At the limit.', undefined, { error: { limit: 'organization' } }));
    expect(await uploadToStore(org.api, 'cs_x', meta, copy, { sleep })).toMatchObject({ quota: "this organization's 20 GiB is used" });
  });

  it('another 429 (busy) is tried again', async () => {
    const { api, calls } = fakeApi((n) => (n === 0 ? new CloudError(429, 'queue_full', 'busy') : uploading));
    const fetch = (async () => new Response(null)) as any;
    expect((await uploadToStore(api, 'cs_x', meta, copy, { fetch, sleep })).ok).toBe(true);
    expect(calls.map((c) => `${c.method} ${c.route}`)).toEqual(['PUT ', 'PUT ', 'POST /complete']);
  });

  it('a failed complete is tried again without sending the bytes again', async () => {
    const { api, calls } = fakeApi(() => uploading, (_r, n) => (n === 0 ? new CloudError(503, 'unavailable', 'down') : {}));
    let puts = 0;
    const fetch = (async () => (puts++, new Response(null))) as any;
    expect((await uploadToStore(api, 'cs_x', meta, copy, { fetch, sleep })).ok).toBe(true);
    expect(puts).toBe(1);
    expect(calls.map((c) => `${c.method} ${c.route}`)).toEqual(['PUT ', 'POST /complete', 'POST /complete']);
  });

  it('a refusal fails the row; a fail answered 409 (the row is stored after all) is no failure', async () => {
    const bad = new CloudError(400, 'invalid_request', 'bad');
    const failed = fakeApi(() => bad);
    expect(await uploadToStore(failed.api, 'cs_x', meta, copy, { sleep })).toEqual({ ok: false, reason: 'bad', rowFailed: true });
    const stored = fakeApi(() => bad, () => new CloudError(409, 'invalid_state', 'The attachment is attached.'));
    expect((await uploadToStore(stored.api, 'cs_x', meta, copy, { sleep })).ok).toBe(true);
    const removed = fakeApi(() => bad, () => new CloudError(409, 'invalid_state', 'The attachment is deleted.', undefined, { error: { state: 'deleted' } }));
    expect(await uploadToStore(removed.api, 'cs_x', meta, copy, { sleep })).toEqual({ ok: false, reason: 'the file was removed', rowFailed: true });
  });

  it('says when even the fail call did not land, so the copy is kept', async () => {
    const down = new CloudError(503, 'unavailable', 'down');
    const { api, calls } = fakeApi(() => down, () => down);
    expect(await uploadToStore(api, 'cs_x', meta, copy, { sleep })).toEqual({ ok: false, reason: 'down', rowFailed: false });
    expect(calls.filter((c) => c.route === '/fail')).toHaveLength(3);
  });

  it('a service without the route yet (a deploy under way) is tried again, and the copy kept', async () => {
    const none = new CloudError(404, 'not_found', 'No such route.');
    const { api, calls } = fakeApi(() => none, () => none);
    expect(await uploadToStore(api, 'cs_x', meta, copy, { sleep })).toMatchObject({ ok: false, rowFailed: false });
    expect(calls.map((c) => c.method)).toEqual(['PUT', 'PUT', 'PUT', 'POST', 'POST', 'POST']);
  });

  it('a copy gone fails the row without calling the store', async () => {
    const { api, calls } = fakeApi(() => uploading);
    expect(await uploadToStore(api, 'cs_x', meta, path.join(dir, 'gone.png'), { sleep })).toMatchObject({ ok: false, reason: 'the copy of the file to upload is gone' });
    expect(calls.map((c) => c.route)).toEqual(['/fail']);
  });
});

describe('failRow', () => {
  it('a 409 (the row is ready, attached or deleted already) is settled, not failed', async () => {
    const { api } = fakeApi(() => ({}), () => new CloudError(409, 'conflict', 'ready'));
    expect(await failRow(api, 'cs_x', meta, 'x', sleep)).toBe('settled');
  });

  it('a fail refused for good (403, 404) leaves nothing to try, so the copy can go', async () => {
    const { api, calls } = fakeApi(() => ({}), () => new CloudError(404, 'session_not_found', 'no such session'));
    expect(await failRow(api, 'cs_x', meta, 'x', sleep)).toBe('failed');
    expect(calls).toHaveLength(1);
  });

  it('a fail that keeps failing for a reason that can pass is tried three times, and keeps the copy', async () => {
    const { api, calls } = fakeApi(() => ({}), () => new CloudError(429, 'queue_full', 'busy'));
    expect(await failRow(api, 'cs_x', meta, 'x', sleep)).toBe(false);
    expect(calls).toHaveLength(3);
  });
});
