// The isolation boundary of a helper (work 218, slice H): a session writes all of a clone's `.git`, and a helper's git
// runs beside the token socket. So for each way a repository can name a program, every script a helper runs is run on
// a clone that names one, and the program must not have run. Then what those scripts did with the clone's own
// configuration and still do without it: real git, on the host, with local remotes.
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { configureAsRunner } from './as-runner.js';
import { hostScripts } from './script-runner.js';

const tmp = mkdtempSync(path.join(tmpdir(), 'helper-git-'));
const gitconfig = path.join(tmp, 'gitconfig');
writeFileSync(gitconfig, '[user]\n\tname = check\n\temail = check@localhost\n[init]\n\tdefaultBranch = main\n[protocol "file"]\n\tallow = always\n');
const env = { PATH: process.env.PATH, HOME: tmp, GIT_CONFIG_GLOBAL: gitconfig, GIT_CONFIG_NOSYSTEM: '1' };
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const remote = path.join(tmp, 'remotes', 'alpha.git');
const subRemote = path.join(tmp, 'remotes', 'sub.git');
const seed = path.join(tmp, 'seed');
const template = path.join(tmp, 'template');
const ran = path.join(tmp, 'ran');
const program = path.join(tmp, 'planted.sh');
/** Asks for a password, as GitHub does for a private repository: where git turns to a credential helper. */
const locked = createServer((_, res) => void res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="x"' }).end());
let lockedUrl = '';

let n = 0;
let root: string;
let clones: string;
let clone: string;
const run = (script: string, args: string[], stdin?: string) => hostScripts(clones).run(script, args, { stdin, timeoutMs: 20_000 });
const commit = (dir: string, file: string, text: string) => {
  writeFileSync(path.join(dir, file), text);
  git(dir, 'add', '-A');
  git(dir, 'commit', '--quiet', '-m', file);
};

beforeAll(async () => {
  configureAsRunner(undefined, env);
  await new Promise<void>((r) => locked.listen(0, '127.0.0.1', r));
  lockedUrl = `http://127.0.0.1:${(locked.address() as AddressInfo).port}/alpha.git`;
  writeFileSync(program, `#!/bin/sh\necho "$0 $*" >>${ran}\ncat 2>/dev/null\nexit 0\n`, { mode: 0o755 });
  for (const r of [remote, subRemote]) git(tmp, 'init', '--quiet', '--bare', r);
  git(remote, 'config', 'uploadpack.allowFilter', 'true');
  const sub = path.join(tmp, 'seed-sub');
  git(tmp, 'init', '--quiet', sub);
  commit(sub, 's.txt', 's\n');
  git(sub, 'push', '--quiet', subRemote, 'HEAD:main');
  git(tmp, 'init', '--quiet', seed);
  commit(seed, 'a.txt', 'a\n');
  git(seed, 'submodule', '--quiet', 'add', subRemote, 'sub');
  git(seed, 'commit', '--quiet', '-m', 'sub');
  git(seed, 'push', '--quiet', remote, 'HEAD:main', 'HEAD:old');
  git(tmp, 'clone', '--quiet', '--recurse-submodules', remote, template);
  // What the scripts find new: a commit that moves the submodule too, and a branch that is gone.
  commit(sub, 's.txt', 's2\n');
  git(sub, 'push', '--quiet', subRemote, 'HEAD:main');
  git(path.join(seed, 'sub'), 'pull', '--quiet', 'origin', 'main');
  commit(seed, 'a.txt', 'a2\n');
  git(seed, 'push', '--quiet', remote, 'HEAD:main', ':old');
});
afterAll(() => {
  locked.close();
  rmSync(tmp, { recursive: true, force: true });
});
beforeEach(() => {
  root = path.join(tmp, `p${++n}`);
  clones = path.join(root, 'ws');
  clone = path.join(clones, 'alpha');
  mkdirSync(clones, { recursive: true });
  execFileSync('cp', ['-a', template, clone]);
  git(clone, 'branch', 'sp/old');
  rmSync(ran, { force: true });
});

const set = (dir: () => string, ...kv: [string, string][]) => () => {
  for (const [k, v] of kv) git(dir(), 'config', '--add', k, v);
};
const own = () => clone;
const sub = () => path.join(clone, 'sub');
const plants: Record<string, () => void> = {
  'credential.helper': () => {
    git(clone, 'config', 'remote.origin.url', lockedUrl);
    git(clone, 'config', 'credential.helper', program);
  },
  'an included file': () => {
    writeFileSync(path.join(clone, '.git', 'more'), `[credential]\n\thelper = ${program}\n[core]\n\tfsmonitor = ${program}\n`);
    git(clone, 'config', 'include.path', 'more');
  },
  'core.askPass': () => {
    git(clone, 'config', 'remote.origin.url', lockedUrl);
    git(clone, 'config', 'core.askPass', program);
  },
  'a rewritten remote (url.insteadOf, ext::)': () => {
    for (const to of [remote, lockedUrl]) set(own, [`url.ext::${program} .insteadOf`, to])();
    set(own, ['protocol.ext.allow', 'always'])();
  },
  'another remote.origin.url': () => {
    git(clone, 'config', 'remote.origin.url', `ext::${program}`);
    git(clone, 'config', 'protocol.ext.allow', 'always');
  },
  'remote.origin.uploadpack': set(own, ['remote.origin.uploadpack', `${program};git-upload-pack`]),
  'a hook': () => {
    for (const h of ['reference-transaction', 'post-merge', 'post-index-change']) symlinkSync(program, path.join(clone, '.git', 'hooks', h));
  },
  'core.hooksPath': () => {
    mkdirSync(path.join(root, 'hooks'));
    symlinkSync(program, path.join(root, 'hooks', 'reference-transaction'));
    git(clone, 'config', 'core.hooksPath', path.join(root, 'hooks'));
  },
  'core.fsmonitor': set(own, ['core.fsmonitor', program]),
  'a filter': () => {
    set(own, ['filter.p.clean', program], ['filter.p.smudge', program])();
    writeFileSync(path.join(clone, '.git', 'info', 'attributes'), '* filter=p\n');
  },
  "a submodule's configuration": () => {
    set(sub, ['core.fsmonitor', program], ['filter.p.clean', program], ['remote.origin.uploadpack', `${program};git-upload-pack`])();
    writeFileSync(path.join(clone, '.git', 'modules', 'sub', 'info', 'attributes'), '* filter=p\n');
  },
  'a promisor remote for a missing object': () => {
    set(own, ['remote.e.url', `ext::${program}`], ['protocol.ext.allow', 'always'], ['remote.e.promisor', 'true'])();
    writeFileSync(path.join(clone, '.git', 'refs', 'remotes', 'origin', 'gone'), `${'1'.repeat(40)}\n`);
  },
};

describe('a helper runs nothing a session can write', () => {
  it.each(Object.keys(plants))('%s', async (name) => {
    plants[name]!();
    // A change git has to read, there and in the submodule: a session's worktree, for the scripts that look at one.
    const touched = [path.join(clone, 'a.txt'), path.join(clone, 'sub', 's.txt')];
    const was = touched.map((f) => readFileSync(f));
    for (const f of touched) appendFileSync(f, 'x\n');
    await run('ws-inspect.sh', ['--only=state', clones, clones, 'alpha']);
    const origin = git(clone, 'config', 'remote.origin.url');
    git(clone, 'config', 'remote.origin.url', 'https://github.com/acme/alpha.git'); // the only kind with a thread mirror
    await run('ws-snapshot.sh', [clones, 'T1', 'alpha']);
    git(clone, 'config', 'remote.origin.url', origin);
    for (const [i, f] of touched.entries()) writeFileSync(f, was[i]!);
    await run('ws-inspect.sh', [clones, clones, 'alpha'], '1\tnode_modules\n');
    for (const url of [remote, lockedUrl]) {
      await run('ws-syncall.sh', ['fetch', clones, '10'], `alpha\t${url}\tmain\n`);
      await run('ws-syncall.sh', ['refresh', clones, '10'], `alpha\t${url}\tmain\n`);
      await run('ws-fetch.sh', [clones, 'alpha', url, 'main']);
    }
    await run('ws-syncall.sh', ['forward', clones, '10'], `alpha\t${remote}\tmain\n`);
    await run('ws-sync.sh', [clones, 'alpha', 'main', remote]);
    await run('ws-forget.sh', [clones, 'sp/old', 'alpha']);
    expect(existsSync(ran) ? readFileSync(ran, 'utf8') : '').toBe('');
  });
});

describe("the scripts still do their work without the clone's configuration", () => {
  const tip = () => git(seed, 'rev-parse', 'HEAD');

  it('ws-sync.sh fetches from the URL it is given, prunes what is packed and fast-forwards the checkout', async () => {
    git(clone, 'pack-refs', '--all');
    git(clone, 'config', 'remote.origin.url', '/nowhere');
    const short = git(seed, 'rev-parse', '--short', 'HEAD');
    expect(await run('ws-sync.sh', [clones, 'alpha', '', remote])).toBe(`alpha\tok\tmoved\t${short}\t\n`);
    expect(git(clone, 'rev-parse', 'HEAD', 'main', 'origin/main').split('\n')).toEqual([tip(), tip(), tip()]);
    expect(readFileSync(path.join(clone, 'a.txt'), 'utf8')).toBe('a2\n');
    expect(git(clone, 'status', '--porcelain', '--ignore-submodules')).toBe('');
    expect(git(clone, 'for-each-ref', '--format=%(refname)', 'refs/remotes')).toBe('refs/remotes/origin/HEAD\nrefs/remotes/origin/main');
    expect(git(clone, 'reflog', '-1', '--format=%gs')).toContain('Fast-forward');
  });

  it('a base the clone does not know is asked of the remote, and an empty one keeps its place on the line', async () => {
    git(clone, 'remote', 'set-head', 'origin', '--delete');
    expect(await run('ws-syncall.sh', ['refresh', clones, '10'], `alpha\t${remote}\t\n`)).toMatch(/^alpha\tok\tmain\tfetched\t\d+\t\n$/);
    expect(git(clone, 'rev-parse', 'origin/main')).toBe(tip());
  });

  it('a partial clone stays partial, and its checkout gets the contents it needs', async () => {
    rmSync(clone, { recursive: true });
    await run('ws-clone.sh', [clones, 'alpha', `file://${remote}`, 'blob:none', '']);
    commit(seed, 'big.txt', 'one\n');
    commit(seed, 'big.txt', 'two\n');
    git(seed, 'push', '--quiet', remote, 'HEAD:main');
    expect(await run('ws-sync.sh', [clones, 'alpha', 'main', `file://${remote}`])).toMatch(/^alpha\tok\tmoved\t/);
    expect(readFileSync(path.join(clone, 'big.txt'), 'utf8')).toBe('two\n');
    // The older content was never downloaded.
    expect(git(clone, 'rev-list', '--objects', '--all', '--missing=print')).toContain(`?${git(seed, 'rev-parse', 'HEAD~1:big.txt')}`);
  });

  it('ws-inspect.sh sees work left in a submodule of a worktree', async () => {
    const state = async () => (await run('ws-inspect.sh', ['--only=state', clones, root, 'wt'])).split('\t')[2];
    git(clone, 'worktree', 'add', '--quiet', '-b', 'sp/k1', path.join(root, 'wt'));
    git(path.join(root, 'wt'), 'submodule', '--quiet', 'update', '--init');
    expect(await state()).toBe('clean');
    writeFileSync(path.join(root, 'wt', 'sub', 'new.txt'), 'n');
    expect(await state()).toBe('dirty');
    rmSync(path.join(root, 'wt', 'sub', 'new.txt'));
    expect(await state()).toBe('clean');
    commit(path.join(root, 'wt', 'sub'), 'new.txt', 'n');
    expect(await state()).toBe('dirty');
  });

  it('ws-forget.sh deletes the branch and what a push wrote about it, never one that is checked out', async () => {
    git(clone, 'config', 'branch.sp/old.merge', 'refs/heads/sp/old');
    expect(await run('ws-forget.sh', [clones, 'sp/old', 'alpha'])).toBe('alpha\tok\n');
    expect(git(clone, 'branch', '--list', 'sp/old')).toBe('');
    expect(readFileSync(path.join(clone, '.git', 'config'), 'utf8')).not.toContain('sp/old');
    git(clone, 'worktree', 'add', '--quiet', '-b', 'sp/k1', path.join(root, 'wt'));
    expect(await run('ws-forget.sh', [clones, 'sp/k1', 'alpha'])).toMatch(/^alpha\tfailed\terror: /);
  });

  it('a `.git` that is a link is no clone', async () => {
    execFileSync('mv', [path.join(clone, '.git'), path.join(root, 'elsewhere')]);
    symlinkSync(path.join(root, 'elsewhere'), path.join(clone, '.git'));
    expect(await run('ws-fetch.sh', [clones, 'alpha', remote, 'main'])).toBe(`alpha\tfailed\tfatal: no git directory at ${clone}\n`);
    expect(await run('ws-inspect.sh', ['--only=state', clones, clones, 'alpha'])).toBe('1\tok\tdirty\t-\t\t\n');
  });
});
