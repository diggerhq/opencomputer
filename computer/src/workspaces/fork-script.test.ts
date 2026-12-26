// bin/ws-fork.sh and the part of bin/ws-add.sh that finishes it, against real git in a temp dir: the fork has the
// source's commits, uncommitted changes and conversation, and the source stays as it was.
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { configureAsRunner } from './as-runner.js';
import { hostScripts } from './script-runner.js';

let tmp: string, clones: string, source: string, fork: string, homes: string;
let env: NodeJS.ProcessEnv;
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const run = (script: string, args: string[], stdin?: string) => hostScripts(clones).run(script, args, { stdin, timeoutMs: 20_000 });
const put = (file: string, text: string) => (mkdirSync(path.dirname(file), { recursive: true }), writeFileSync(file, text));
const forkIt = (repos: string[], paths = '') => run('ws-fork.sh', [clones, source, 'sp/new', path.join(homes, 'old'), path.join(homes, 'new'), ...repos], paths);
const addIt = (repo = 'alpha') => run('ws-add.sh', [clones, fork, 'sp/new', '0', `${repo}=main`]);

beforeEach(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), 'ws-fork-'));
  [clones, source, fork, homes] = ['ws', 'source', 'fork', 'homes'].map((d) => path.join(tmp, d));
  for (const d of [clones, source, fork, path.join(homes, 'old'), path.join(homes, 'new')]) mkdirSync(d, { recursive: true });
  writeFileSync(path.join(tmp, 'gitconfig'), '[user]\n\tname = t\n\temail = t@localhost\n[init]\n\tdefaultBranch = main\n');
  env = { PATH: process.env.PATH, HOME: tmp, GIT_CONFIG_GLOBAL: path.join(tmp, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' };
  configureAsRunner(undefined, env);
  const remote = path.join(tmp, 'alpha.git');
  git(tmp, 'init', '--quiet', '--bare', remote);
  git(tmp, 'clone', '--quiet', remote, path.join(clones, 'alpha'));
  const clone = path.join(clones, 'alpha');
  put(path.join(clone, '.gitignore'), 'ignored/\n');
  for (const f of ['kept', 'edited', 'staged', 'deleted']) put(path.join(clone, f), 'first\n');
  git(clone, 'add', '-A');
  git(clone, 'commit', '--quiet', '-m', 'first');
  git(clone, 'push', '--quiet', 'origin', 'main');
  git(clone, 'remote', 'set-head', 'origin', 'main');
  await run('ws-add.sh', [clones, source, 'sp/old', '0', 'alpha=main']);
});

describe('ws-fork.sh', () => {
  it("gives the fork the source's commits and what it had not committed, and leaves the source alone", async () => {
    const from = path.join(source, 'alpha');
    put(path.join(from, 'committed'), 'mine\n');
    git(from, 'add', 'committed');
    git(from, 'commit', '--quiet', '-m', 'mine');
    put(path.join(from, 'edited'), 'second\n');
    put(path.join(from, 'staged'), 'second\n');
    git(from, 'add', 'staged');
    rmSync(path.join(from, 'deleted'));
    put(path.join(from, 'dir/-new name\n'), 'new\n');
    symlinkSync('kept', path.join(from, 'link'));
    put(path.join(from, 'run.sh'), '#!/bin/sh\n');
    execFileSync('chmod', ['+x', path.join(from, 'run.sh')]);
    put(path.join(from, 'ignored/x'), 'no\n');
    put(path.join(from, 'big'), '');
    truncateSync(path.join(from, 'big'), 51 * 1024 * 1024);
    git(from, 'init', '--quiet', 'inner'); // a repository of its own, with no commit
    put(path.join(clones, 'alpha/.git/hooks/reference-transaction'), '#!/bin/sh\nexit 1\n');
    execFileSync('chmod', ['+x', path.join(clones, 'alpha/.git/hooks/reference-transaction')]);
    const before = git(from, 'status', '--porcelain', '-z');
    const head = git(from, 'rev-parse', 'HEAD').trim();

    expect(await forkIt(['alpha'])).toBe(`alpha\tok\t${head}\t1\n.home\tok\t0\n`);
    expect(git(from, 'status', '--porcelain', '-z')).toBe(before);
    rmSync(path.join(clones, 'alpha/.git/hooks/reference-transaction'));

    expect(await addIt()).toBe(`alpha\tok\tsp/new\tmain\t${head}\t\n`);
    const to = path.join(fork, 'alpha');
    expect(git(to, 'status', '--porcelain', '-z', '-uall').split('\0').filter(Boolean).sort()).toEqual(
      [' D deleted', ' M edited', ' M staged', '?? dir/-new name\n', '?? link', '?? run.sh'].sort(),
    );
    expect(readFileSync(path.join(to, 'edited'), 'utf8')).toBe('second\n');
    expect(readFileSync(path.join(to, 'dir/-new name\n'), 'utf8')).toBe('new\n');
    expect(lstatSync(path.join(to, 'link')).isSymbolicLink()).toBe(true);
    expect(statSync(path.join(to, 'run.sh')).mode & 0o111).not.toBe(0);
    expect(git(to, 'for-each-ref', 'refs/opencomputer')).toBe('');
    // What the fork does next is its own, and a second start lays nothing over it.
    put(path.join(to, 'edited'), 'third\n');
    await addIt();
    expect(readFileSync(path.join(to, 'edited'), 'utf8')).toBe('third\n');
    expect(readFileSync(path.join(from, 'edited'), 'utf8')).toBe('second\n');
  });

  it('with nothing uncommitted makes the branch alone', async () => {
    const head = git(path.join(source, 'alpha'), 'rev-parse', 'HEAD').trim();
    expect(await forkIt(['alpha'])).toBe(`alpha\tok\t${head}\t0\n.home\tok\t0\n`);
    await addIt();
    expect(git(path.join(fork, 'alpha'), 'status', '--porcelain')).toBe('');
  });

  it('copies the paths it is given from one home to the other, without a line still being written', async () => {
    put(path.join(homes, 'old/p/a.jsonl'), '{"n":1}\n{"n":2}\n{"n":');
    put(path.join(homes, 'old/p/a/tool-results/t.txt'), 'out');
    expect(await forkIt([], 'p/a.jsonl\tp/a.jsonl\np/a\tp/a\nnone\tnone\np/a/tool-results\tq/r\n')).toBe('.home\tok\t3\n');
    expect(readFileSync(path.join(homes, 'new/p/a.jsonl'), 'utf8')).toBe('{"n":1}\n{"n":2}\n');
    expect(readFileSync(path.join(homes, 'new/p/a/tool-results/t.txt'), 'utf8')).toBe('out');
    expect(readFileSync(path.join(homes, 'new/q/r/t.txt'), 'utf8')).toBe('out');
    expect(readFileSync(path.join(homes, 'old/p/a.jsonl'), 'utf8')).toMatch(/\{"n":$/);
  });

  it('passes over a worktree the source has deleted', async () => {
    rmSync(path.join(source, 'alpha'), { recursive: true });
    expect(await forkIt(['alpha'])).toBe('alpha\tok\t-\t0\n.home\tok\t0\n');
    expect(git(path.join(clones, 'alpha'), 'branch', '--list', 'sp/new')).toBe('');
  });

  it('leaves nothing for the fork when a repository fails', async () => {
    put(path.join(homes, 'old/a'), 'x');
    put(path.join(source, 'broken/.git'), 'gitdir: /nowhere\n');
    const out = await forkIt(['alpha', 'broken'], 'a\ta\n');
    expect(out).toMatch(/^broken\tfailed\t.+\n\.home\tfailed\t.+\n$/);
    expect(existsSync(path.join(homes, 'new/a'))).toBe(false);
    expect(git(path.join(clones, 'alpha'), 'branch', '--list', 'sp/new')).toBe('');
  });
});
