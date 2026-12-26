import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ScriptRunner } from '../../workspaces/script-runner.js';
import type { AsRunner } from './podman.js';
import type { SandboxRecord } from './records.js';
import type { SandboxStandby, StandbyTake } from './standby.js';

// HOST_DATA is read when protocol.ts loads, so SP_DATA must be set first.
const data = mkdtempSync(path.join(os.tmpdir(), 'sp-wsp-'));
process.env.SP_DATA = data;
const definition = path.join(data, 'def', 'acme.json');
process.env.SP_DEFINITION = definition;
const { useScripts } = await import('../../workspaces/clones.js');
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

/** ws-add.sh's lines: each repository added; a standby's (`+`) one with what came of it, `taken` unless `standby` says. */
const added = (standby: Record<string, string> = {}) => (args: string[]) => args.slice(4).map((arg) => {
  const a = arg.replace(/^\+/, '');
  const [name, base = 'main'] = a.split('=');
  return `${name}\tok\tsp/C1-1-1\t${base}\tabc123\t${arg.startsWith('+') ? `\t${standby[name] ?? 'taken'}` : ''}\n`;
}).join('');

function rig(answer: (args: string[]) => string | Error = added(), standby?: Pick<SandboxStandby, 'take'>) {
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
  const w = sandboxWorkspaces({ as, records, mounts: mounts({ as, root: '/opt/r1', dataDir: data }), scripts, pid: async () => 4242, standby });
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

  it('prepare: a new thread takes its person\'s standby once, in `dirs` before anything is mounted, and fork.done says what came of it', async () => {
    const takes: string[] = [];
    let answer: StandbyTake = 'taken';
    const t = rig(added({ beta: 'moved' }), { take: async (r, names) => (takes.push(`${r.key} ${names.join(' ')}`), answer) });
    await t.w.dirs(t.records.get(ID)!, ['alpha', 'beta']);
    await t.w.dirs(t.records.get(ID)!, ['alpha', 'beta']); // a start that is repeated takes no second time
    expect(takes).toEqual(['C1:1.1 alpha beta']);
    const { times } = await t.w.prepare(ID, ['alpha', 'beta']);
    expect(t.runs.at(0)!.args.slice(4)).toEqual(['+alpha', '+beta=trunk']); // any detached worktree there is the standby's
    expect(times).toMatchObject({ standby: 'taken', standbyMoved: 1 });
    expect(Object.keys(t.records.get(ID)!.repos!)).toEqual(['alpha', 'beta']);
    await t.w.dirs(t.records.get(ID)!, ['alpha']); // the record has `repos` now: never a take
    expect(takes.length).toBe(1);
  });

  it('prepare: none, stale or a take whose worktree had to be added after all are reported, the workspace made as before', async () => {
    const cases: [StandbyTake, Record<string, string>, StandbyTake][] = [
      ['none', { alpha: '', beta: '' }, 'none'],
      ['stale', { alpha: '', beta: '' }, 'stale'],
      ['failed', { alpha: '', beta: '' }, 'failed'],
      ['taken', { beta: 'failed' }, 'failed'], // the switch failed: ws-add.sh removed it and added the worktree
    ];
    for (const [took, lines, outcome] of cases) {
      const t = rig(added(lines), { take: async () => took });
      await t.w.dirs(t.records.get(ID)!, ['alpha', 'beta']);
      const { times, record } = await t.w.prepare(ID, ['alpha', 'beta']);
      expect(times.standby).toBe(outcome);
      expect(Object.keys(record.repos!)).toEqual(['alpha', 'beta']);
    }
  });
});
