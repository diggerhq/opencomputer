import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Unavailable } from './unavailable.js';
import { contentType, createWorkspaceFiles, type Workspace, type WorkspaceFiles } from './workspace-files.js';

let root: string;
let ws: Workspace;
let files: WorkspaceFiles;
const actor = { id: 'usr_a', name: 'A', via: 'opc', client: 'opc/0.1.0' };

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'wsfiles-'));
  const fork = path.join(root, 'fork');
  mkdirSync(path.join(fork, 'repo/.git'), { recursive: true });
  mkdirSync(path.join(fork, 'repo/src'), { recursive: true });
  writeFileSync(path.join(fork, 'repo/.git/HEAD'), 'ref');
  writeFileSync(path.join(fork, 'repo/src/a.ts'), 'export const a = 1;\n');
  writeFileSync(path.join(fork, 'repo/README.md'), '# hi\n');
  writeFileSync(path.join(fork, 'repo/bin.dat'), Buffer.from([1, 0, 2]));
  symlinkSync('/etc', path.join(fork, 'escape'));
  ws = { sessionId: 'cs_t', forkPath: fork };
  files = createWorkspaceFiles({ dir: path.join(root, 'scratch') });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const tarOf = (dir: string) => execFileSync('tar', ['-c', '-C', dir, '.']);
const body = (b: Buffer) => Readable.from([b]);
const collect = async (r: Readable) => {
  const parts: Buffer[] = [];
  for await (const c of r) parts.push(c as Buffer);
  return Buffer.concat(parts);
};

describe('file', () => {
  it('guesses types without rendering HTML', () => {
    expect(contentType('x.bin', Buffer.from([0, 1]))).toBe('application/octet-stream');
    expect(contentType('page.html', Buffer.from('<html>'))).toBe('text/plain; charset=utf-8');
    expect(contentType('x.png', Buffer.alloc(0))).toBe('image/png');
  });
});

describe('upload', () => {
  function srcDir(content: string) {
    const src = path.join(root, `src-${Math.random()}`);
    mkdirSync(path.join(src, 'lib'), { recursive: true });
    writeFileSync(path.join(src, 'lib/x.txt'), content);
    return src;
  }

  it('never overwrites what was not uploaded', async () => {
    const r = await files.upload(ws, 'repo', 'tar', actor, body(tarOf(srcDir('x'))));
    expect('error' in r && r.error.code).toBe('path_exists');
    expect(await files.canUpload(ws, 'repo')).toMatchObject({ error: { code: 'path_exists' } });
  });
});

describe('an upload that is cut (work 103, C13)', () => {
  const opc = () => readdirSync(ws.forkPath).filter((n) => n.startsWith('.opc-'));
  const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it('leaves none when the body stops halfway, and the next upload removes what an earlier one could not', async () => {
    const big = path.join(root, 'big');
    mkdirSync(big);
    writeFileSync(path.join(big, 'a.bin'), Buffer.alloc(300_000, 7));
    const tar = tarOf(big);
    const cut = new Readable({ read() {} });
    cut.push(tar.subarray(0, 100_000));
    const up = files.upload(ws, 'half', 'tar', actor, cut);
    await settle(200);
    cut.destroy(new Error('the request ended'));
    expect(await up).toMatchObject({ error: { code: 'invalid_archive' } });
    expect(opc()).toEqual([]);
    // What a script that was killed outright left (the container stopped, the machine went down).
    mkdirSync(path.join(ws.forkPath, '.opc-upload-half-0000'));
    mkdirSync(path.join(ws.forkPath, '.opc-replaced-half-0000'));
    expect(await files.upload(ws, 'half', 'tar', actor, body(tar))).toMatchObject({ upload: { path: 'half', bytes: 300_000 } });
    expect(opc()).toEqual([]);
  });
});

describe('where the scripts run (work 103, C13)', () => {
  /** A place whose root is the fork under another name: what a container's /workspace is to the host's path. */
  function elsewhere() {
    const started: { script: string; args: string[]; write?: boolean; stdin?: boolean }[] = [];
    const inside = path.join(root, 'inside');
    symlinkSync(ws.forkPath, inside);
    const f = createWorkspaceFiles({
      dir: path.join(root, 'scratch2'),
      place: () => ({
        root: inside,
        spawn(argv, mode) {
          started.push({ script: argv[2], args: argv.slice(3), ...mode });
          return spawn(argv[0], argv.slice(1), { stdio: ['pipe', 'pipe', 'pipe'] });
        },
      }),
    });
    return { f, started, nowhere: { sessionId: 'cs_t', forkPath: '/nonexistent/on/this/host' } };
  }

  it('reaches every file through the place, never through the host path, and nothing chosen by the caller is script text', async () => {
    const { f, started, nowhere } = elsewhere();
    const l = await f.list(nowhere, { path: 'repo', depth: 2 });
    expect('entries' in l && l.entries.map((e) => e.path)).toEqual(['repo/.git', 'repo/README.md', 'repo/bin.dat', 'repo/src', 'repo/src/a.ts']);
    const one = await f.file(nowhere, 'repo/README.md');
    if ('error' in one) throw new Error(one.error.code);
    expect((await collect(one.read().stream)).toString()).toBe('# hi\n');
    const a = await f.archive(nowhere, 'repo/src');
    expect(a).toMatchObject({ files: 2, bytes: 20 });
    const up = await f.upload(nowhere, 'pushed', 'tar', actor, body(tarOf(path.join(ws.forkPath, 'repo/src'))));
    expect(up).toMatchObject({ upload: { path: 'pushed', files: 2 } });
    expect(readFileSync(path.join(ws.forkPath, 'pushed/a.ts'), 'utf8')).toContain('export const a');
    for (const s of started) {
      expect(s.args[0]).toBe('sh');
      expect(s.args[1]).toBe(path.join(root, 'inside'));
      for (const word of ['repo', 'README', 'pushed']) expect(s.script.includes(word), word).toBe(false);
    }
    // Only an upload's scripts may change the workspace, and only its unpacking reads standard input.
    const writers = started.filter((s) => s.write);
    expect(writers.map((s) => s.args[2].replace(/-[0-9a-f]{12}$/, ''))).toEqual(['.opc-upload-pushed', '.opc-upload-pushed']);
    expect(started.filter((s) => s.stdin)).toHaveLength(1);
    expect(started.filter((s) => !s.write).length).toBeGreaterThanOrEqual(5);
  });

  it('holds a symlink to the place it is resolved in: outside is invalid_path for every read', async () => {
    const { f, nowhere } = elsewhere();
    symlinkSync('/etc/hostname', path.join(ws.forkPath, 'repo/leak'));
    symlinkSync('README.md', path.join(ws.forkPath, 'repo/alias'));
    for (const p of ['escape', 'repo/leak', 'escape/hostname']) {
      expect(await f.file(nowhere, p), p).toMatchObject({ error: { code: 'invalid_path' } });
      expect(await f.archive(nowhere, p), p).toMatchObject({ error: { code: 'invalid_path' } });
    }
    expect(await f.file(nowhere, 'repo/alias')).toMatchObject({ size: 5 });
    expect(await f.file(nowhere, 'repo/src')).toMatchObject({ error: { code: 'path_not_found' } });
    expect(await f.file(nowhere, 'repo/nope')).toMatchObject({ error: { code: 'path_not_found' } });
    expect(await f.canUpload(nowhere, '../x')).toMatchObject({ error: { code: 'invalid_path' } });
    expect(await f.canUpload(nowhere, '.hidden')).toMatchObject({ error: { code: 'invalid_path' } });
  });

  describe('a session that stops under a script (work 103, C13)', () => {
    /** A place whose scripts numbered in `lose` are killed as a stopped container kills them, after printing `said`. */
    function stopping(lose: number[], said = '') {
      const started: { write?: boolean }[] = [];
      const lost = new Set<unknown>();
      const f = createWorkspaceFiles({
        dir: path.join(root, 'scratch5'),
        place: () => ({
          root: ws.forkPath,
          spawn(argv, mode) {
            started.push({ write: mode.write });
            if (!lose.includes(started.length)) return spawn(argv[0], argv.slice(1), { stdio: ['pipe', 'pipe', 'pipe'] });
            const p = spawn('/bin/sh', ['-c', 'printf %s "$1"; kill -9 $$', 'sh', said], { stdio: ['pipe', 'pipe', 'pipe'] });
            lost.add(p);
            return p;
          },
          lost: async (p) => lost.has(p),
        }),
      });
      return { f, started };
    }

    it('a download that had sent nothing starts again; one that had sent bytes fails, and says why', async () => {
      const t = stopping([2]);
      const file = await t.f.file(ws, 'repo/README.md');
      if ('error' in file) throw new Error(file.error.code);
      const r = file.read();
      expect((await collect(r.stream)).toString()).toBe('# hi\n');
      await r.done;
      expect(t.started).toHaveLength(3);
      const cut = stopping([2], 'half');
      const again = await cut.f.file(ws, 'repo/README.md');
      if ('error' in again) throw new Error(again.error.code);
      const c = again.read();
      expect((await collect(c.stream)).toString()).toBe('half');
      await expect(c.done).rejects.toBeInstanceOf(Unavailable);
      expect(cut.started).toHaveLength(2);
    });
  });
});
