import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ScriptError, type ScriptRunner } from '../../workspaces/script-runner.js';
import type { AsRunner } from './podman.js';
import type { SandboxRecord } from './records.js';

// HOST_DATA is read when protocol.ts loads, so SP_DATA must be set first.
const data = mkdtempSync(path.join(os.tmpdir(), 'sp-wsp-'));
process.env.SP_DATA = data;
const definition = path.join(data, 'def', 'acme.json');
process.env.SP_DEFINITION = definition;
const { saveBotList } = await import('../../workspaces/bot-definition.js');
const { serial, useScripts } = await import('../../workspaces/clones.js');
const { mounts } = await import('./mounts.js');
const { sandboxRecords } = await import('./records.js');
const { sandboxWorkspaces } = await import('./workspace.js');

mkdirSync(path.dirname(definition), { recursive: true });
writeFileSync(path.join(data, 'def', 'AGENTS.md'), 'house rules\n');
writeFileSync(definition, JSON.stringify({
  name: 'acme',
  repos: [
    { name: 'alpha', remote: 'https://github.com/acme/alpha' },
    { name: 'beta', remote: 'https://github.com/acme/beta', branch: 'trunk' },
    { name: 'lazy', remote: 'https://github.com/acme/lazy', clone: 'lazy', description: 'on demand' },
  ],
  rootFiles: { 'AGENTS.md': 'AGENTS.md' },
}));

const ID = '00aa11bb22cc33dd';
const ws = path.join(data, 'people', 'pat', 'ws');
const clone = (name: string) => mkdirSync(path.join(ws, name, '.git'), { recursive: true });
/** The names of the regular files in a tar stream. */
const tarNames = (tar: Buffer) => {
  const names: string[] = [];
  for (let at = 0; at + 512 <= tar.length && tar[at]; ) {
    names.push(tar.subarray(at, at + 100).toString().replace(/\0.*$/, ''));
    at += 512 + Math.ceil(Number.parseInt(tar.subarray(at + 124, at + 135).toString(), 8) / 512) * 512;
  }
  return names;
};
const tarText = (tar: Buffer, name: string) => {
  const at = tar.indexOf(Buffer.from(name.padEnd(100, '\0')));
  return tar.subarray(at + 512, at + 512 + Number.parseInt(tar.subarray(at + 124, at + 135).toString(), 8)).toString();
};

function rig(answer: (args: string[]) => string | Error = (args) => args.slice(4).map((a) => `${a.split('=')[0]}\tok\tsp/C1-1-1\t${a.split('=')[1] ?? 'main'}\tabc123\t\n`).join('')) {
  const log: string[] = [];
  const runs: { args: string[]; stdin?: Buffer; timeoutMs: number }[] = [];
  const as: AsRunner = { settled: async () => {}, run: async (argv) => (log.push(argv.join(' ').replaceAll(data, '')), ''), podman: async (args) => (log.push(`podman ${args.slice(0, 7).join(' ').replaceAll(data, '')}`), '') };
  const records = sandboxRecords(mkdtempSync(path.join(data, 'records-')));
  const record: SandboxRecord = { id: ID, person: 'pat', key: 'C1:1.1', createdAt: '2026-11-12T00:00:00.000Z', usedAt: '2026-11-12T00:00:00.000Z' };
  records.write(record);
  const scripts = (): ScriptRunner => ({
    clones: '/clones', workspace: () => '/workspace',
    async run(script, args, o) {
      runs.push({ args, stdin: o.stdin as Buffer | undefined, timeoutMs: o.timeoutMs });
      log.push(`${script} ${args.slice(3).join(' ')}${o.stdin ? ' <tar' : ''}`);
      const a = o.stdin ? '' : answer(args);
      if (a instanceof Error) throw a;
      return a;
    },
  });
  const w = sandboxWorkspaces({ as, records, mounts: mounts({ as, root: '/opt/r1', dataDir: data }), scripts, pid: async () => 4242 });
  return { w, log, runs, records, record };
}

afterEach(() => vi.useRealTimers());
beforeEach(() => {
  rmSync(ws, { recursive: true, force: true });
  clone('alpha');
  clone('beta');
  writeFileSync(path.join(ws, '.workspace-prepared'), 'now\n'); // nothing is cloned in the background
  useScripts(() => ({
    clones: ws, workspace: () => '',
    run: async (_s, args) => (clone(args[1]), `${args[1]}\tok\n`),
  }));
});

describe('a sandboxed thread\'s workspace (work 103, "Sequences")', () => {
  it('prepare: no `repos` in the record when the root files could not be written, so the next start prepares again', async () => {
    const t = rig();
    const scripts = t.runs;
    const w = sandboxWorkspaces({
      as: { settled: async () => {}, run: async () => '', podman: async () => '' }, records: t.records, mounts: mounts({ as: { settled: async () => {}, run: async () => '', podman: async () => '' }, root: '/opt/r1', dataDir: data }), pid: async () => 1,
      scripts: () => ({ clones: '/clones', workspace: () => '/workspace', run: async (_s, args, o) => {
        scripts.push({ args, timeoutMs: o.timeoutMs });
        if (o.stdin) throw new Error('ws-add.sh: tar: write error');
        return 'alpha\tok\tb\tmain\tabc\t\n';
      } }),
    });
    await expect(w.prepare(ID, ['alpha'])).rejects.toThrow('write error');
    expect(t.records.get(ID)?.repos).toBeUndefined();
  });

  it('a spare\'s bind fails at once when ws-add.sh times out, instead of unpacking into the same stuck container (work 216)', async () => {
    const t = rig(() => new ScriptError('ws-add.sh', null, '', true));
    await expect(t.w.prepare(ID, ['alpha'], { failOnTimeout: true })).rejects.toThrow('timed out');
    expect(t.runs.filter((r) => r.stdin)).toEqual([]);
    // A cold start goes on without the worktrees, as before.
    const c = rig(() => new ScriptError('ws-add.sh', null, '', true));
    await c.w.prepare(ID, ['alpha']);
    expect(c.runs.filter((r) => r.stdin)).toHaveLength(1);
    // A failure that is not a timeout does not fail the bind either.
    const f = rig(() => new ScriptError('ws-add.sh', 1, 'boom'));
    await f.w.prepare(ID, ['alpha'], { failOnTimeout: true });
    expect(f.runs.filter((r) => r.stdin)).toHaveLength(1);
  });

  it('checkout: resolved against the definition, cloned by a helper, its two mounts added, its worktree added, the record and its copy updated', async () => {
    const t = rig();
    await t.w.prepare(ID, ['alpha']);
    t.log.length = 0;
    const out = await t.w.checkout(ID, ['acme/lazy', 'nope', '../alpha', 'lazy']);
    expect(out).toEqual(expect.arrayContaining([
      { name: 'lazy', dir: 'lazy', branch: 'sp/C1-1-1', from: 'origin/main', base: 'abc123' },
      { name: 'nope', dir: 'nope', branch: 'sp/C1-1-1', from: '', base: '', error: 'no repository nope in this workspace; the list is in AGENTS.md' },
      expect.objectContaining({ name: '../alpha', error: expect.stringContaining('no repository') }),
    ]));
    expect(out.length).toBe(3);
    expect(t.log).toEqual([
      '/bin/mkdir -p -- /people/pat/sessions/C1-1-1 /people/pat/ws /people/pat/wt/C1-1-1/lazy',
      `podman unshare python3 -I /opt/r1/bin/sandbox-mount.py 4242 ${ID} pat`,
      'ws-add.sh 0 lazy',
      'ws-add.sh 0 <tar',
    ]);
    expect(Object.keys(t.records.get(ID)!.repos!)).toEqual(['alpha', 'lazy']);
    const tar = t.runs.at(-1)!.stdin!;
    expect(tarNames(tar)).toEqual(['.fork.json']); // AGENTS.md is the session's by now
    expect(Object.keys(JSON.parse(tarText(tar, '.fork.json')).repos)).toEqual(['alpha', 'lazy']);
  });

  it("checkout: a repository taken from a published bot while its checkout waited is not cloned again nor mounted, and fails alone", async () => {
    const t = rig();
    const BOT = 'bot-cs_abcdefgh12345678';
    const m = mounts({ as: { settled: async () => {}, run: async () => '', podman: async () => '' }, root: '/opt/r1', dataDir: data });
    const cloned: string[] = [];
    useScripts(() => ({ clones: m.clones(BOT), workspace: () => '', run: async (_s, args) => (cloned.push(args[1]), mkdirSync(path.join(m.clone(BOT, args[1]), '.git'), { recursive: true }), `${args[1]}\tok\n`) }));
    t.records.write({ ...t.record, person: BOT, repos: {} });
    const [alpha, beta] = ['alpha', 'beta'].map((name) => ({ name, remote: `https://github.com/acme/${name}` }));
    saveBotList(BOT, { repos: [alpha, beta], revision: 1, removing: [] });
    let removed = () => {};
    const removal = serial(m.clone(BOT, 'beta'), () => new Promise<void>((r) => (removed = r)));
    const out = t.w.checkout(ID, ['alpha', 'beta']);
    await new Promise((r) => setImmediate(r));
    saveBotList(BOT, { repos: [alpha], revision: 2, removing: [] });
    removed();
    await removal;
    expect((await out).map((x) => [x.name, x.error]).sort()).toEqual([['alpha', undefined], ['beta', 'beta is no longer in this workspace']]);
    expect(cloned).toEqual(['alpha']);

    // The other wait: both clones are there, and the thread's own turn has not come.
    saveBotList(BOT, { repos: [alpha, beta], revision: 3, removing: [] });
    let free = () => {};
    const busy = serial(`sandbox:${ID}`, () => new Promise<void>((r) => (free = r)));
    const again = t.w.checkout(ID, ['alpha', 'beta']);
    await vi.waitFor(() => expect(cloned).toEqual(['alpha', 'beta']));
    await new Promise((r) => setImmediate(r));
    saveBotList(BOT, { repos: [alpha], revision: 4, removing: [] });
    free();
    await busy;
    expect((await again).map((x) => [x.name, x.error]).sort()).toEqual([['alpha', undefined], ['beta', 'beta is no longer in this workspace']]);

    // A removal that comes between that question and the mount waits until both are mounted.
    saveBotList(BOT, { repos: [alpha, beta], revision: 5, removing: [] });
    const order: string[] = [];
    let taking: Promise<void> | undefined;
    const as: AsRunner = {
      settled: async () => {},
      run: async () => ((taking = serial(m.clone(BOT, 'beta'), async () => void order.push('removed'))), await new Promise((r) => setImmediate(r)), ''),
      podman: async () => (order.push('mounted'), ''),
    };
    const w = sandboxWorkspaces({ as, records: t.records, mounts: mounts({ as, root: '/opt/r1', dataDir: data }), pid: async () => 1, scripts: () => ({ clones: '/clones', workspace: () => '/workspace', run: async (_s, args, o) => (o.stdin ? '' : args.slice(4).map((a) => `${a}\tok\tb\tmain\tabc\t\n`).join('')) }) });
    expect((await w.checkout(ID, ['alpha', 'beta'])).map((x) => x.error)).toEqual([undefined, undefined]);
    await taking;
    expect(order).toEqual(['mounted', 'removed']);
  });
});
