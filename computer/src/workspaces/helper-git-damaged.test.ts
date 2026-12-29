// A session can damage a clone, make its files large or put a pipe in them. The scripts a helper runs then say so in
// limited time, never that a branch or a checkout is gone, detached or current, and go on to the next clone.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { clone, clones, commit, env, git, hanging, quickly, quickScripts, remote, root, run, template } from './helper-git-rig.js';

describe('a clone git cannot read, or gives no answer on, is said to be that', () => {
  it('ws-sync.sh does not call no answer a detached HEAD or a diverged branch', async () => {
    git(clone, 'fetch', '--quiet', 'origin');
    for (const asked of ['symbolic-ref', 'merge-base'])
      expect(quickly(asked, 'ws-sync.sh', ['--only=forward', clones, 'alpha', 'main', remote]), asked).toMatch(/^alpha\tok\tkept\t[0-9a-f]+\tfast-forward: fatal: git gave no answer in 3 s\n$/);
  });

  it('no read of what a session writes is waited for without a limit', async () => {
    git(clone, 'fetch', '--quiet', 'origin');
    git(clone, 'worktree', 'add', '--quiet', '-b', 'sp/k1', path.join(root, 'wt'));
    const forward = ['--only=forward', clones, 'alpha', 'main', remote];
    expect(hanging('find', '*/objects', 'ws-sync.sh', forward)).toMatch(/^alpha\tfailed\tfatal: .* could not be looked through/);
    expect(hanging('cmp', '*/HEAD', 'ws-sync.sh', forward)).toMatch(/^alpha\tok\tkept\t[0-9a-f]+\tfast-forward: HEAD could not be read again\n$/);
    for (const arg of ['*/wt/.git', '*/commondir'])
      expect(hanging('head', arg, 'ws-inspect.sh', ['--only=state', clones, root, 'wt']), arg).toMatch(/^1\tok\tdirty\t/);
  });

  it("a clone whose configuration is not read in time is left alone", async () => {
    const forward = ['--only=forward', clones, 'alpha', 'main', remote];
    for (const arg of ['core.sparseCheckout', 'remote.origin.url', 'remote.origin.fetch', 'remote.origin.promisor'])
      expect(hanging('git', arg, 'ws-sync.sh', forward, undefined, '*'), arg).toMatch(/^alpha\tfailed\tfatal: the configuration in .* could not be read/);
  }, 60_000);

  it('ws-snapshot.sh waits for no git on the clone without a limit', async () => {
    rmSync(path.join(clone, 'a.txt')); // something deleted, so every step runs
    const why = { '*^{tree}': 'fatal: git gave no answer in 3 s', 'hash-object': 'fatal: git gave no answer in 3 s', '--index-info': 'could not write what changed', show: 'fatal: git gave no answer in 3 s', 'commit-tree': 'could not commit the snapshot' };
    for (const [arg, said] of Object.entries(why))
      expect(hanging('git', arg, 'ws-snapshot.sh', [clones, 'T1', 'alpha=https://github.com/acme/alpha'], undefined, '*'), arg).toBe(`1\tfailed\t${said}\n`);
  }, 60_000);

  it('ws-snapshot.sh fails when it cannot tell what GitHub has, or prepare the repository it builds in', async () => {
    commit(clone, 'mine.txt', 'mine\n'); // so there is a first commit to ask the parent of
    const args = [clones, 'T1', 'alpha=https://github.com/acme/alpha'];
    for (const arg of ['rev-list', '*^', 'init']) expect(hanging('git', arg, 'ws-snapshot.sh', args, undefined, '*'), arg).toMatch(/^1\tfailed\t(fatal: git gave no answer in 3 s|could not prepare the snapshot)\n$/);
    writeFileSync(path.join(clone, '.git', 'info', 'exclude'), '/x\n');
    execFileSync('cp', ['-a', clone, path.join(clones, 'beta')]);
    // The second is still answered: the script goes on.
    expect(hanging('cp', '*/alpha/.git/info/exclude', 'ws-snapshot.sh', [...args, 'beta=https://github.com/acme/beta'])).toMatch(/^1\tfailed\tcould not prepare the snapshot\n2\tfailed\tno thread mirror/);
  }, 60_000);

  it('a damaged branch is not a branch that is not there', async () => {
    const heads = path.join(clone, '.git', 'refs', 'heads');
    const none = '1\tok\tnone\t-\t-\t0\t-\n';
    const snapshot = () => run('ws-snapshot.sh', [clones, 'T1', 'alpha=https://github.com/acme/alpha']);
    for (const text of ['garbage\n', '', 'ref: refs/heads/gone\n']) {
      writeFileSync(path.join(heads, 'sp', 'old'), text);
      expect(await run('ws-forget.sh', [clones, 'sp/old', 'alpha']), text).toMatch(/^alpha\tfailed\t(fatal|error): /);
      writeFileSync(path.join(heads, 'main'), text);
      expect(await snapshot(), text).toMatch(/^1\tfailed\t(fatal|error): /);
    }
    // Neither the file nor an entry in packed-refs; and the empty directory a deleted `sp/old/x` leaves.
    rmSync(path.join(heads, 'sp', 'old'));
    expect(await run('ws-forget.sh', [clones, 'sp/old', 'alpha'])).toBe('alpha\tok\n');
    mkdirSync(path.join(heads, 'sp', 'old'));
    expect(await run('ws-forget.sh', [clones, 'sp/old', 'alpha'])).toBe('alpha\tok\n');
    rmSync(path.join(heads, 'main'));
    rmSync(path.join(clone, '.git', 'packed-refs'), { force: true });
    expect(await snapshot()).toBe(none);
  });

  it('ws-syncall.sh does not call a checkout git cannot read detached or current', async () => {
    const fetch = () => run('ws-syncall.sh', ['fetch', clones, '10'], `alpha\t${remote}\tmain\n`);
    for (const file of ['HEAD', 'refs/heads/main']) {
      const f = path.join(clone, '.git', file);
      const was = readFileSync(f);
      writeFileSync(f, 'garbage\n');
      expect(await fetch(), file).toMatch(/^alpha\tok\tmain\t(fetched|failed)\t\d+\tkept\t\t(fetch: .*; )?fatal: [^;]*\n$/);
      writeFileSync(f, was);
    }
    rmSync(path.join(clone, '.git', 'refs', 'heads', 'main'));
    rmSync(path.join(clone, '.git', 'packed-refs'), { force: true });
    expect(await fetch()).toMatch(/^alpha\tok\tmain\tfetched\t\d+\tkept\t[0-9a-f]+\tfatal: /);
    git(clone, 'update-ref', '--no-deref', 'HEAD', 'origin/main');
    expect(await fetch()).toMatch(/\tkept\t[0-9a-f]+\tcheckout is on a detached HEAD, not main; not fast-forwarded\n$/);
  });

  it('a commondir that is a link, or names no directory, is a failure and not a worktree without a git directory', async () => {
    git(clone, 'worktree', 'add', '--quiet', '-b', 'sp/k1', path.join(root, 'wt'));
    const f = path.join(clone, '.git', 'worktrees', 'wt', 'commondir');
    const snapshot = () => run('ws-snapshot.sh', [root, 'T1', 'wt=https://github.com/acme/alpha']);
    writeFileSync(path.join(root, 'junk'), 'junk\n');
    writeFileSync(path.join(root, 'good'), `${clone}/.git\n`);
    for (const to of ['junk', 'good', 'nothing']) {
      rmSync(f);
      symlinkSync(path.join(root, to), f);
      expect(await snapshot(), to).toMatch(/^1\tfailed\tfatal: .*commondir could not be read/);
    }
    rmSync(f);
    writeFileSync(f, 'junk\n');
    expect(await snapshot()).toMatch(/^1\tfailed\tfatal: .*commondir could not be read/);
  });

  it('a file of one line is not read whole when a session made it large', async () => {
    const wt = path.join(root, 'wt');
    git(clone, 'worktree', 'add', '--quiet', '-b', 'sp/k1', wt);
    const inspect = async () => (await run('ws-inspect.sh', ['--only=state', clones, root, 'wt'])).split('\t')[2];
    expect(await inspect()).toBe('clean');
    const own = path.join(clone, '.git', 'worktrees', 'wt');
    for (const file of ['HEAD', 'gitdir', '../../config', '../../refs/heads/main']) {
      const f = path.join(own, file);
      const was = readFileSync(f);
      truncateSync(f, 3 * 2 ** 20);
      expect(await inspect(), file).toBe('dirty');
      expect(await run('ws-snapshot.sh', [root, 'T1', 'wt=https://github.com/acme/alpha']), file).toMatch(/^1\tfailed\tfatal: .* is larger than 1 MB/);
      writeFileSync(f, was);
    }
    // One line of 250 MB, with 200 MB of address space: read to its first 4096 bytes only.
    writeFileSync(path.join(wt, '.git'), Buffer.concat([Buffer.from('gitdir: '), Buffer.alloc(250 * 2 ** 20, 'a')]));
    const out = execFileSync('sh', ['-c', 'ulimit -v 200000; exec sh "$@"', 'sh', path.resolve('bin/ws-snapshot.sh'), root, 'T1', 'wt=https://github.com/acme/alpha'], { env, encoding: 'utf8', timeout: 20_000 });
    expect(out).toBe('1\tok\tnone\t-\t-\t0\t-\n'); // it names no directory, which only a script that read it can say
  });

  it("the question for a clone's base has its own limit, not a fetch's", async () => {
    git(clone, 'remote', 'set-head', 'origin', '--delete');
    execFileSync('cp', ['-a', template, path.join(clones, 'beta')]);
    expect(quickly('set-head', 'ws-syncall.sh', ['fetch', clones, '60'], `alpha\t${remote}\t\nbeta\t${remote}\t\n`)).toMatch(/^alpha\tfailed\t.*\nbeta\tok\tmain\tfetched\t/);
  });

  it('ws-forget.sh does not call a branch gone when git gives no answer', async () => {
    expect(quickly('rev-parse', 'ws-forget.sh', [clones, 'sp/old', 'alpha'])).toMatch(/^alpha\tfailed\t.*git gave no answer in 3 s\n$/);
  });

  it('ws-forget.sh does not call a branch gone when git cannot read it', async () => {
    writeFileSync(path.join(clone, '.git', 'HEAD'), 'nonsense\n');
    expect(await run('ws-forget.sh', [clones, 'sp/old', 'alpha'])).toMatch(/^alpha\tfailed\tfatal: /);
    expect(existsSync(path.join(clone, '.git', 'refs', 'heads', 'sp', 'old'))).toBe(true);
  });

  it('a link to a file of patterns is read, and a pipe in the worktree is waited for a limited time', async () => {
    writeFileSync(path.join(root, 'mine'), '/new.txt\n');
    rmSync(path.join(clone, '.git', 'info', 'exclude'), { force: true });
    symlinkSync(path.join(root, 'mine'), path.join(clone, '.git', 'info', 'exclude'));
    writeFileSync(path.join(clone, 'new.txt'), 'n');
    const state = async () => (await run('ws-inspect.sh', ['--only=state', clones, clones, 'alpha'])).split('\t')[2];
    expect(await state()).toBe('clean');
    execFileSync('mkfifo', [path.join(clone, '.gitignore')]);
    const short = quickScripts();
    expect(execFileSync('sh', [path.join(short, 'ws-sync.sh'), '--only=forward', clones, 'alpha', 'main', remote], { env, encoding: 'utf8', timeout: 20_000 })).toMatch(/^alpha\tok\tkept\t.*git gave no answer in 3 s\n$/);
    // Twelve paths to ask about: only if the first without an answer is the last does it end in time.
    expect(execFileSync('sh', [path.join(short, 'ws-inspect.sh'), clones, clones, 'alpha'], { env, encoding: 'utf8', timeout: 20_000, input: '1\tx\n'.repeat(12) })).toMatch(/^1\tok\tdirty\t-\tmain\t[^\t]*\n$/);
  }, 40_000);

  it("a pipe or the script's own input in the git directory costs no other clone its turn", async () => {
    execFileSync('cp', ['-a', template, path.join(clones, 'beta')]);
    const lines = `alpha\t${remote}\tmain\nbeta\t${remote}\tmain\n`;
    for (const file of ['config', 'HEAD', 'refs/heads/main']) {
      const f = path.join(clone, '.git', file);
      const was = readFileSync(f);
      for (const plant of [() => execFileSync('mkfifo', [f]), () => symlinkSync('/dev/stdin', f)]) {
        rmSync(f);
        plant();
        for (const mode of ['fetch', 'refresh']) expect(await run('ws-syncall.sh', [mode, clones, '10'], lines), file).toMatch(/^alpha\tfailed\t.*\nbeta\tok\tmain\tfetched\t/);
      }
      rmSync(f);
      writeFileSync(f, was);
    }
  });
});
