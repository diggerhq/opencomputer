import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import type { Waiting } from './api/person-files.js';
import { type CloudApi, CloudError } from './cloud.js';
import { sentDir } from './sent-copy.js';
import { authorOf, copyPersonFiles, personFiles } from './slack-files.js';

const SF = 'sf_cccccccccccccccc';
const file = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  name: `${id}.png`,
  mimetype: 'image/png',
  size: 11,
  url_private_download: `https://files.slack.com/files-pri/T1-${id}/x.png`,
  permalink: `https://acme.slack.com/files/U1/${id}/x.png`,
  ...over,
});

describe('authorOf', () => {
  it("names a member or a Slack person the store takes, else nobody", () => {
    expect(authorOf('usr_ann')).toBe('user:usr_ann');
    expect(authorOf('slack:T1:U2')).toBe('user:slack:T1:U2');
    for (const x of [undefined, '', 'ann', 'agent:cs_1', 'slack:T1:u2']) expect(authorOf(x)).toBeNull();
  });
});

describe('personFiles', () => {
  it("makes an entry per file with its permalink; the message's own and held files are copyable, a linked one is not", () => {
    const m = {
      ts: '10.1',
      files: [file('F1'), file('F1')],
      context: [{ ok: true, context: true, messages: [{ name: '<@U2>', ts: '9.1', text: 'held', slackFiles: [file('F2')], by: 'user:slack:T1:U2' }] }],
      linked: [{ ok: true, attached: [file('F3')] }, { ok: false, attached: [file('F4')] }],
    };
    const out = personFiles(m as never, SF, 'user:usr_ann');
    expect(out.map((f) => [f.ref.name, f.copy?.author, f.copy?.messageTs])).toEqual([
      ['F1.png', 'user:usr_ann', '10.1'],
      ['F2.png', 'user:slack:T1:U2', '9.1'],
      ['F3.png', undefined, undefined],
    ]);
    expect(out[0]!.ref).toEqual({ id: expect.stringMatching(/^at_/), name: 'F1.png', mimetype: 'image/png', bytes: 11, external: { surfaceId: SF, url: 'https://acme.slack.com/files/U1/F1/x.png' } });
    expect(new Set(out.map((f) => f.ref.id)).size).toBe(3);
  });

  it('makes none without a Slack surface or a page to link, and bytes null when Slack gives no size', () => {
    expect(personFiles({ ts: '1.1', files: [file('F1')] }, undefined, null)).toEqual([]);
    expect(personFiles({ ts: '1.1', files: [file('F1', { permalink: undefined }), file('F2', { permalink: 'http://x' })] }, SF, null)).toEqual([]);
    const [f] = personFiles({ ts: '1.1', files: [file('F1', { size: undefined, mimetype: undefined })] }, SF, null);
    expect(f!.ref).toMatchObject({ bytes: null, mimetype: 'image/png' });
    // A Slack id the store would refuse: an entry, no copy.
    expect(personFiles({ ts: '1.1', files: [file('f/1')] }, SF, null)[0]!.copy).toBeUndefined();
  });
});

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const HOME = mkdtempSync(path.join(os.tmpdir(), 'slack-files-'));
afterAll(() => rmSync(HOME, { recursive: true, force: true }));
afterEach(() => vi.unstubAllGlobals());

function fakeApi(put: () => unknown, down = false) {
  const calls: { method: string; route: string; body?: any }[] = [];
  const api: CloudApi = {
    call: async (method, route, o) => {
      calls.push({ method, route, body: o?.body });
      if (method === 'PUT') {
        const r = put();
        if (r instanceof Error) throw r;
        return r;
      }
      if (down) throw new CloudError(503, 'unavailable', 'down');
      return {};
    },
  };
  return { api, calls };
}

describe('copyPersonFiles', () => {
  const taken = (cwd: string): Waiting[] => {
    const [f] = personFiles({ ts: '10.1', files: [file('F1')] }, SF, 'user:usr_ann');
    return [{ file: f!, eventId: 'ev_1', turnId: 'tn_1' }];
  };
  const deps = (cwd: string, api: CloudApi, counts: number[], sleep?: (ms: number) => Promise<void>) => ({
    sleep,
    cwd: () => cwd,
    sessionId: () => 'cs_x',
    api: () => api,
    slackToken: () => 'xoxb-test',
    dir: () => path.join(cwd, 'att'),
    uploading: (d: 1 | -1) => void counts.push(d),
  });
  const stubFetch = () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (u: string) => (urls.push(String(u)), String(u).includes('slack') ? new Response(PNG, { headers: { 'content-type': 'image/png' } }) : new Response(null))));
    return urls;
  };

  it('downloads the file, creates the row with author, external and Slack ids, uploads it and drops the copy', async () => {
    const cwd = mkdtempSync(path.join(HOME, 'ok-'));
    const urls = stubFetch();
    const { api, calls } = fakeApi(() => ({ attachment: { state: 'uploading' }, upload: { url: 'https://store.test/put', method: 'PUT', headers: {} } }));
    const counts: number[] = [];
    const w = taken(cwd);
    await copyPersonFiles(w, deps(cwd, api, counts));
    expect(calls.map((c) => c.method)).toEqual(['PUT', 'POST']);
    expect(calls[0]!.body).toEqual({
      sessionId: 'cs_x', name: 'F1.png',
      mimetype: 'image/png',
      bytes: PNG.length,
      eventId: 'ev_1',
      turnId: 'tn_1',
      author: 'user:usr_ann',
      external: w[0]!.file.ref.external,
      slack: { fileId: 'F1', messageTs: '10.1' },
    });
    expect(calls[1]!.route).toMatch(/\/complete$/);
    expect(urls).toEqual(['https://files.slack.com/files-pri/T1-F1/x.png', 'https://store.test/put']);
    expect(counts).toEqual([1, -1]);
    expect(existsSync(sentDir(cwd)) ? readdirSync(sentDir(cwd)).filter((n) => n.startsWith('at_')) : []).toEqual([]);
  });

  it('under slackFiles: link (a 403) makes no row and fails none', async () => {
    const cwd = mkdtempSync(path.join(HOME, 'link-'));
    stubFetch();
    const { api, calls } = fakeApi(() => new CloudError(403, 'forbidden', 'This organization keeps people’s Slack files in Slack.', 'slack_files_link'));
    await copyPersonFiles(taken(cwd), deps(cwd, api, []));
    expect(calls.map((c) => c.method)).toEqual(['PUT']);
    expect(readdirSync(sentDir(cwd)).filter((n) => n.startsWith('at_'))).toEqual([]);
  });

  it('a copy whose row is left uploading (its fail not landed) stays in .sent/ for the re-drive', async () => {
    const cwd = mkdtempSync(path.join(HOME, 'keep-'));
    vi.stubGlobal('fetch', vi.fn(async (u: string) => (String(u).includes('slack') ? new Response(PNG) : new Response('down', { status: 503 }))));
    const { api } = fakeApi(() => ({ attachment: { state: 'uploading' }, upload: { url: 'https://store.test/put', method: 'PUT', headers: {} } }), true);
    await copyPersonFiles(taken(cwd), deps(cwd, api, [], () => Promise.resolve()));
    const [kept] = readdirSync(sentDir(cwd)).filter((n) => n.startsWith('at_'));
    // Its session named, so a fork of this workspace does not re-drive it into its own session (sent-redrive.ts).
    expect(JSON.parse(readFileSync(path.join(sentDir(cwd), kept!, 'meta.json'), 'utf8')).sessionId).toBe('cs_x');
  });

  it('a create that never made the row (refused, or no answer three times) makes none: under `link` there is never a row', async () => {
    for (const e of [new CloudError(403, 'forbidden', 'no scope'), new CloudError(503, 'unavailable', 'down')]) {
      const cwd = mkdtempSync(path.join(HOME, 'nocreate-'));
      stubFetch();
      const { api, calls } = fakeApi(() => e);
      await copyPersonFiles(taken(cwd), deps(cwd, api, [], () => Promise.resolve()));
      expect(calls.every((c) => c.method === 'PUT')).toBe(true);
      expect(readdirSync(sentDir(cwd)).filter((n) => n.startsWith('at_'))).toEqual([]);
    }
  });

  it('a row made whose bytes never land is failed, as piece 4 fails its own', async () => {
    const cwd = mkdtempSync(path.join(HOME, 'bytes-'));
    vi.stubGlobal('fetch', vi.fn(async (u: string) => (String(u).includes('slack') ? new Response(PNG) : new Response('down', { status: 503 }))));
    const { api, calls } = fakeApi(() => ({ attachment: { state: 'uploading' }, upload: { url: 'https://store.test/put', method: 'PUT', headers: {} } }));
    await copyPersonFiles(taken(cwd), deps(cwd, api, [], () => Promise.resolve()));
    expect(calls.at(-1)!.route).toMatch(/\/fail$/);
  });

  it('a download that fails makes no row: the chip stays the link', async () => {
    const cwd = mkdtempSync(path.join(HOME, 'fail-'));
    vi.stubGlobal('fetch', vi.fn(async () => new Response('no', { status: 404 })));
    const { api, calls } = fakeApi(() => ({}));
    await copyPersonFiles(taken(cwd), deps(cwd, api, []));
    expect(calls).toEqual([]);
  });
});
