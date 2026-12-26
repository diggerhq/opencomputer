// bin/ws-*.sh against real git in a temp dir: the line each prints, and that a second run gives the same.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { configureAsRunner } from './as-runner.js';
import { hostScripts } from './script-runner.js';

const tmp = mkdtempSync(path.join(tmpdir(), 'ws-scripts-'));
const gitconfig = path.join(tmp, 'gitconfig');
writeFileSync(gitconfig, '[user]\n\tname = check\n\temail = check@localhost\n[init]\n\tdefaultBranch = main\n');
const env = { PATH: process.env.PATH, HOME: tmp, GIT_CONFIG_GLOBAL: gitconfig, GIT_CONFIG_NOSYSTEM: '1' };
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const remote = path.join(tmp, 'remotes', 'alpha.git');
const clones = path.join(tmp, 'ws');
const workspace = path.join(tmp, 'sessions', 'k1');
const s = hostScripts(clones);
const run = (script: string, args: string[], stdin?: string) => s.run(script, args, { stdin, timeoutMs: 20_000 });

beforeAll(async () => {
  configureAsRunner(undefined, env);
  mkdirSync(remote, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  git(remote, 'init', '--quiet', '--bare');
  const seed = mkdtempSync(path.join(tmp, 'seed-'));
  git(seed, 'init', '--quiet');
  writeFileSync(path.join(seed, '.gitignore'), 'node_modules/\n');
  git(seed, 'add', '-A');
  git(seed, 'commit', '--quiet', '-m', 'first');
  git(seed, 'push', '--quiet', remote, 'HEAD:main');
  await run('ws-clone.sh', [clones, 'alpha', remote, '', '']);
});

describe('workspace scripts', () => {
  it('ws-add.sh makes a worktree on the branch from origin/<base>, once', async () => {
    const base = git(path.join(clones, 'alpha'), 'rev-parse', 'origin/main');
    const line = `alpha\tok\tsp/k1\tmain\t${base}\t\n`;
    expect(await run('ws-add.sh', [clones, workspace, 'sp/k1', '0', 'alpha=main'])).toBe(line);
    expect(git(path.join(workspace, 'alpha'), 'symbolic-ref', '--short', 'HEAD')).toBe('sp/k1');
    expect(git(path.join(workspace, 'alpha'), 'for-each-ref', '--format=%(upstream)', 'refs/heads/sp/k1')).toBe(''); // not tracking origin/main
    // Again, with a fetch and the base left to the script: the same line, the worktree untouched.
    writeFileSync(path.join(workspace, 'alpha', 'work.txt'), 'kept');
    expect(await run('ws-add.sh', [clones, workspace, 'sp/k1', '1', 'alpha'])).toBe(line);
    expect(existsSync(path.join(workspace, 'alpha', 'work.txt'))).toBe(true);
    // A worktree whose directory was deleted is added again, on the branch that exists.
    execFileSync('rm', ['-rf', path.join(workspace, 'alpha')]);
    expect(await run('ws-add.sh', [clones, workspace, 'sp/k1', '0', 'alpha=main'])).toBe(line);
  });

  it('a clone keeps what only a registry elsewhere reaches: gc never prunes, and .git/worktrees is there', async () => {
    const clone = path.join(clones, 'alpha');
    expect(git(clone, 'config', '--local', 'gc.pruneExpire')).toBe('never');
    expect(git(clone, 'config', '--local', 'gc.worktreePruneExpire')).toBe('never');
    git(clone, 'config', '--local', '--unset', 'gc.pruneExpire');
    await run('ws-sync.sh', ['--only=fetch', clones, 'alpha']);
    expect(git(clone, 'config', '--local', 'gc.pruneExpire')).toBe('never');
    expect(existsSync(path.join(clone, '.git', 'worktrees'))).toBe(true);
  });

  it('ws-inspect.sh tells clean from dirty, counts unpushed commits and names the ignored directories, changing nothing', async () => {
    const wt = path.join(workspace, 'alpha');
    const common = git(wt, 'rev-parse', '--git-common-dir');
    const state = () => run('ws-inspect.sh', ['--only=state', clones, workspace, 'alpha']);
    expect(await state()).toBe(`1\tok\tclean\t0\tsp/k1\t${common}\n`);
    expect(await state()).toBe(`1\tok\tclean\t0\tsp/k1\t${common}\n`);
    writeFileSync(path.join(wt, 'new.txt'), 'n');
    expect(await state()).toBe(`1\tok\tdirty\t-\tsp/k1\t${common}\n`);
    git(wt, 'add', '-A');
    git(wt, 'commit', '--quiet', '-m', 'local');
    expect(await state()).toBe(`1\tok\tclean\t1\tsp/k1\t${common}\n`);
    mkdirSync(path.join(wt, 'node_modules'));
    mkdirSync(path.join(wt, 'pkg', 'node_modules'), { recursive: true });
    mkdirSync(path.join(wt, 'venv'));
    // Answered by position: the worktree's among the arguments, the directory's line on stdin.
    const asked = '1\tnode_modules\n1\tvenv\n2\tnode_modules\n1\tpkg/node_modules\n';
    expect(await run('ws-inspect.sh', ['--only=ignored', clones, workspace, 'alpha'], asked)).toBe('1\tok\t-\t-\t-\t-\t1\t4\n');
    expect(await run('ws-inspect.sh', [clones, workspace, 'alpha', 'missing'], asked)).toBe(
      `1\tok\tclean\t1\tsp/k1\t${common}\t1\t4\n2\tok\tdirty\t-\t\t\n`,
    );
  });

  it('ws-inspect.sh runs nothing a session configured: no fsmonitor, no hooks', async () => {
    const clone = path.join(clones, 'alpha');
    const planted = path.join(tmp, 'ran-by-inspect');
    git(clone, 'config', '--local', 'core.fsmonitor', `touch ${planted}; false`);
    try {
      await run('ws-inspect.sh', ['--only=state', clones, workspace, 'alpha']);
      await run('ws-inspect.sh', ['--only=ignored', clones, workspace, 'alpha'], '1\tnode_modules\n');
      expect(existsSync(planted)).toBe(false);
    } finally {
      git(clone, 'config', '--local', '--unset', 'core.fsmonitor');
    }
  });

  it('ws-standby.sh makes a detached worktree at origin/<base>, moves it forward; ws-add.sh `+` switches it onto the branch', async () => {
    const clone = path.join(clones, 'alpha');
    const standby = path.join(tmp, 'sessions', 'k2'); // where a take renames it to; made there, its pointers hold
    mkdirSync(standby, { recursive: true });
    const at = () => git(clone, 'rev-parse', 'origin/main');
    const first = at();
    expect(await run('ws-standby.sh', [clones, standby, 'alpha'])).toBe(`alpha\tok\tmain\t${first}\tmade\n`);
    expect(await run('ws-standby.sh', [clones, standby, 'alpha=main'])).toBe(`alpha\tok\tmain\t${first}\tcurrent\n`);
    // origin moves: moved forward while clean
    const seed = mkdtempSync(path.join(tmp, 'seed-'));
    git(seed, 'clone', '--quiet', remote, '.');
    writeFileSync(path.join(seed, 'two.txt'), '2');
    git(seed, 'add', '-A');
    git(seed, 'commit', '--quiet', '-m', 'second');
    git(seed, 'push', '--quiet', 'origin', 'HEAD:main');
    await run('ws-sync.sh', ['--only=fetch', clones, 'alpha']);
    const second = at();
    expect(await run('ws-standby.sh', [clones, standby, 'alpha'])).toBe(`alpha\tok\tmain\t${second}\tmoved\n`);
    // left as it is when something in it changed
    git(path.join(standby, 'alpha'), 'checkout', '--quiet', '--detach', first);
    writeFileSync(path.join(standby, 'alpha', 'dirty.txt'), 'x');
    expect(await run('ws-standby.sh', [clones, standby, 'alpha'])).toMatch(/^alpha\tfailed\t/);
    execFileSync('rm', [path.join(standby, 'alpha', 'dirty.txt')]);
    // The take: onto sp/k2 from origin/main, `moved` when the standby was behind it
    expect(await run('ws-add.sh', [clones, standby, 'sp/k2', '0', '+alpha'])).toBe(`alpha\tok\tsp/k2\tmain\t${second}\t\tmoved\n`);
    expect(git(path.join(standby, 'alpha'), 'symbolic-ref', '--short', 'HEAD')).toBe('sp/k2');
    expect(git(path.join(standby, 'alpha'), 'for-each-ref', '--format=%(upstream)', 'refs/heads/sp/k2')).toBe('');
    // A worktree on its branch already is no standby's: the line as without `+`
    expect(await run('ws-add.sh', [clones, standby, 'sp/k2', '0', '+alpha'])).toBe(`alpha\tok\tsp/k2\tmain\t${second}\t\t\n`);
  });
});
