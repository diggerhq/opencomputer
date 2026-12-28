import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import type { Waiting } from './api/person-files.js';
import { type CloudApi, CloudError } from './cloud.js';
import { sentDir } from './sent-copy.js';
import { byPass, copyPersonFiles, heldFiles, keptInSlack, personFiles } from './slack-files.js';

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
});

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const HOME = mkdtempSync(path.join(os.tmpdir(), 'slack-files-'));
afterAll(() => rmSync(HOME, { recursive: true, force: true }));
afterEach(() => vi.unstubAllGlobals());

function fakeApi(put: () => unknown, down = false) {
  const calls: { method: string; route: string; body?: any }[] = [];
  const streamed: unknown[] = [];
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
    stream: async (route, body) => (streamed.push([route, body]), new Response(PNG)),
  };
  return { api, calls, streamed };
}

describe('byPass', () => {
  it("says the API's reason in its words, and what is missing when there is no pass", async () => {
    const body = { error: { code: 'slack_refused', message: 'Slack answered with an HTML page (missing files:read scope?).' } };
    const open = byPass({ ...fakeApi(() => ({})).api, stream: async () => Response.json(body, { status: 502 }) }, 'cs_x');
    await expect(open(file('F1', { pass: 'p' }))(new AbortController().signal)).rejects.toThrow('HTTP 502 (Slack answered with an HTML page (missing files:read scope?).)');
    // Who did not give one: the platform for a file on Slack's hosts, and nobody could for one kept elsewhere.
    expect(() => open(file('F1', { url_private: 'https://files.slack.com/a' }))).toThrow('the platform sent no pass');
    expect(() => open(file('F1', { url_private: 'https://drive.google.com/a', url_private_download: undefined }))).toThrow('not kept in Slack but at drive.google.com');
    expect(() => open(file('F1', { url_private: undefined, url_private_download: undefined }))).toThrow('Slack gave no address');
  });
});

describe('heldFiles', () => {
  it('are the newest that fit the room together, a file of no stated size counting as the largest', () => {
    const held = (id: string, size?: number) => ({ id, name: id, ...(size !== undefined && { size }) });
    const m = { context: [{ url: '', ok: true, where: '', context: true, messages: [{ name: 'a', ts: '1', text: '', slackFiles: [held('F1', 60), held('F2', 30)] }, { name: 'b', ts: '2', text: '', slackFiles: [held('F3', 50), held('F4', 20)] }] }] };
    expect(heldFiles(m as never, [], 1000).map((f) => f.id)).toEqual(['F1', 'F2', 'F3', 'F4']);
    // Newest first for the room: F4, F3, then F2 fits where F1 does not.
    expect(heldFiles(m as never, [], 100).map((f) => f.id)).toEqual(['F2', 'F3', 'F4']);
    expect(heldFiles({ context: [{ ...m.context[0]!, messages: [{ name: 'a', ts: '1', text: '', slackFiles: [held('F5')] }] }] } as never, [], 100)).toEqual([]);
    // What the message's own files take is not theirs: 100 less 45 leaves room for F4 alone.
    expect(heldFiles(m as never, [held('F9', 45)], 100).map((f) => f.id)).toEqual(['F4']);
    expect(heldFiles({ context: [{ ...m.context[0]!, ok: false }] } as never)).toEqual([]);
  });
});

describe('copyPersonFiles', () => {
  const taken = (cwd: string): Waiting[] => {
    const [f] = personFiles({ ts: '10.1', files: [file('F1', { pass: 'p1' })] }, SF, 'user:usr_ann');
    return [{ file: f!, eventId: 'ev_1', turnId: 'tn_1' }];
  };
  const deps = (cwd: string, api: CloudApi, counts: number[], sleep?: (ms: number) => Promise<void>) => ({
    sleep,
    cwd: () => cwd,
    sessionId: () => 'cs_x',
    api: () => api,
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
    const { api, calls, streamed } = fakeApi(() => ({ attachment: { state: 'uploading' }, upload: { url: 'https://store.test/put', method: 'PUT', headers: {} } }));
    const counts: number[] = [];
    const w = taken(cwd);
    await copyPersonFiles(w, deps(cwd, api, counts));
    expect(calls.map((c) => c.method)).toEqual(['PUT', 'POST']);
    expect(calls[0]!.body).toEqual({
      name: 'F1.png',
      mimetype: 'image/png',
      bytes: PNG.length,
      eventId: 'ev_1',
      turnId: 'tn_1',
      author: 'user:usr_ann',
      external: w[0]!.file.ref.external,
      slack: { fileId: 'F1', messageTs: '10.1' },
    });
    expect(calls[1]!.route).toMatch(/\/complete$/);
    // The file by its pass, through the API; nothing here asks Slack.
    expect(streamed).toEqual([['/sessions/cs_x/slack-file', { pass: 'p1' }]]);
    expect(urls).toEqual(['https://store.test/put']);
    expect(counts).toEqual([1, -1]);
    expect(existsSync(sentDir(cwd)) ? readdirSync(sentDir(cwd)).filter((n) => n.startsWith('at_')) : []).toEqual([]);
  });

  it('once the store says the organization keeps files in Slack, downloads none for a copy, until a copy is taken again', async () => {
    const cwd = mkdtempSync(path.join(HOME, 'link-'));
    stubFetch();
    const refused = Object.assign(new CloudError(403, 'forbidden', 'kept in Slack'), { reason: 'slack_files_link' });
    const link = fakeApi(() => refused);
    await copyPersonFiles(taken(cwd), deps(cwd, link.api, []));
    expect(link.streamed.length).toBe(1);
    expect(keptInSlack()).toBe(true);
    // A held message's file, not here yet: not downloaded, and no held file is staged at arrival.
    const [held] = personFiles({ ts: '10.2', files: [file('F2', { pass: 'p2' })] }, SF, 'user:usr_ann');
    await copyPersonFiles([{ file: held!, eventId: 'ev_2', turnId: 'tn_2' }], deps(cwd, link.api, []));
    expect(link.streamed.length).toBe(1);
    expect(heldFiles({ context: [{ url: '', ok: true, where: '', context: true, messages: [{ name: 'a', ts: '1', text: '', slackFiles: [file('F3')] }] }] } as never)).toEqual([]);
    // The message's own file is here already: offered again, and taken once the setting is `copy`.
    const copy = fakeApi(() => ({ attachment: { state: 'uploading' }, upload: { url: 'https://store.test/put', method: 'PUT', headers: {} } }));
    await copyPersonFiles(taken(cwd), deps(cwd, copy.api, []));
    expect(copy.streamed).toEqual([]);
    expect(keptInSlack()).toBe(false);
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
});
