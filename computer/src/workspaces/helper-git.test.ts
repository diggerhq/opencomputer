// The isolation boundary of a helper (work 218, slice H): a session writes all of a clone's `.git`, and a helper's git
// runs beside the token socket. So for each way a repository can name a program, every script a helper runs is run on
// a clone that names one, and the program must not have run. Then what those scripts did with the clone's own
// configuration and still do without it: real git, on the host, with local remotes.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { configureAsRunner } from './as-runner.js';
import { hostScripts } from './script-runner.js';

const tmp = mkdtempSync(path.join(tmpdir(), 'helper-git-'));
const gitconfig = path.join(tmp, 'gitconfig');
// On top of the session image's own /etc/gitconfig, which prunes on every fetch.
const imageConfig = path.resolve('deploy/image/gitconfig');
writeFileSync(gitconfig, `[include]\n\tpath = ${imageConfig}\n` + '[user]\n\tname = check\n\temail = check@localhost\n[init]\n\tdefaultBranch = main\n[protocol "file"]\n\tallow = always\n');
const env = { PATH: process.env.PATH, HOME: tmp, GIT_CONFIG_GLOBAL: gitconfig, GIT_CONFIG_NOSYSTEM: '1' };
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const remote = path.join(tmp, 'remotes', 'alpha.git');
const subRemote = path.join(tmp, 'remotes', 'sub.git');
const seed = path.join(tmp, 'seed');
const template = path.join(tmp, 'template');
const ran = path.join(tmp, 'ran');
const program = path.join(tmp, 'planted.sh');
/** As a remote's transport: it ends at once, where one that reads would wait for git as git waits for it. */
const transport = path.join(tmp, 'transport.sh');
/** Asks for a password, as GitHub does for a private repository: where git turns to a credential helper. */
const locked = createServer((_, res) => void res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="x"' }).end());
let lockedUrl = '';

let n = 0;
let root: string;
let clones: string;
let clone: string;
// Many script runs in a case: the default five seconds depend on the machine's load.
vi.setConfig({ testTimeout: 30_000 });
const run = (script: string, args: string[], stdin?: string) => hostScripts(clones).run(script, args, { stdin, timeoutMs: 20_000 });
/** The scripts with a limit of three seconds on each quick git and each read: enough for one that answers, on a loaded machine too. */
const quickScripts = () => {
  const dir = path.join(root, 'bin');
  execFileSync('cp', ['-a', path.resolve('bin'), dir]);
  for (const f of readdirSync(dir).filter((x) => /^ws-.*\.sh$/.test(x))) writeFileSync(path.join(dir, f), readFileSync(path.join(dir, f), 'utf8').replace(/\bws_quick=[1-9]\d*/g, 'ws_quick=3').replace(/\btimeout [12]0 (head|cmp|cp|find|git config)\b/g, 'timeout 3 $1').replace('-le 20 ] || ws_max=20', '-le 3 ] || ws_max=3'));
  return dir;
};
/** A script with those limits, where a program never answers when an argument matches, as at a pipe it reads; `git` in `at` only. */
const hanging = (program: string, arg: string, script: string, args: string[], input?: string, at = program === 'git' ? clone : '*') => {
  const slow = mkdtempSync(path.join(root, 'slow-'));
  writeFileSync(path.join(slow, program), `#!/bin/sh\nfor a in "$@"; do case $PWD:$a in ${at}:${arg}) exec sleep 30 ;; esac; done\nPATH=${env.PATH} exec ${program} "$@"\n`, { mode: 0o755 });
  rmSync(path.join(root, 'bin'), { recursive: true, force: true });
  return execFileSync('sh', [path.join(quickScripts(), script), ...args], { env: { ...env, PATH: `${slow}:${env.PATH}` }, encoding: 'utf8', input, timeout: 20_000 });
};
const quickly = (command: string, script: string, args: string[], input?: string) => hanging('git', command, script, args, input);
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
  writeFileSync(transport, `#!/bin/sh\necho "$0 $*" >>${ran}\nexit 1\n`, { mode: 0o755 });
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
  "a submodule's promisor remote for a missing object": () => {
    const objects = path.join(clone, '.git', 'modules', 'sub', 'objects');
    const tree = git(sub(), 'rev-parse', 'HEAD^{tree}');
    const packs = path.join(root, 'packs');
    execFileSync('mv', [path.join(objects, 'pack'), packs]);
    for (const f of readdirSync(packs).filter((x) => x.endsWith('.pack'))) execFileSync('git', ['unpack-objects', '-q'], { cwd: sub(), env, input: readFileSync(path.join(packs, f)) });
    set(sub, ['remote.e.url', `ext::${transport}`], ['protocol.ext.allow', 'always'], ['remote.e.promisor', 'true'], ['extensions.partialClone', 'e'])();
    git(sub(), 'config', 'core.repositoryformatversion', '1');
    rmSync(path.join(objects, tree.slice(0, 2), tree.slice(2)));
  },
  'a promisor remote for a missing object': () => {
    set(own, ['remote.e.url', `ext::${transport}`], ['protocol.ext.allow', 'always'], ['remote.e.promisor', 'true'])();
    writeFileSync(path.join(clone, '.git', 'refs', 'remotes', 'origin', 'gone'), `${'1'.repeat(40)}\n`);
  },
  // Not configuration but a value the scripts read from a file and gave git as an argument.
  'an origin/HEAD that reads as an option of git fetch': () => {
    set(sub, ['remote.origin.url', `ext::${program}`], ['protocol.ext.allow', 'always'])();
    git(sub(), 'config', '--unset-all', 'remote.origin.url', `^${subRemote}$`);
    writeFileSync(path.join(clone, '.git', 'refs', 'remotes', 'origin', 'HEAD'), 'ref: refs/remotes/origin/--recurse-submodules=yes\n');
  },
  'an origin/HEAD that names a program for git fetch': () =>
    writeFileSync(path.join(clone, '.git', 'refs', 'remotes', 'origin', 'HEAD'), `ref: refs/remotes/origin/--upload-pack=${program}\n`),
};

describe('a helper runs nothing a session can write', () => {
  it.each(Object.keys(plants))('%s', async (name) => {
    plants[name]!();
    // A change git has to read, there and in the submodule: a session's worktree, for the scripts that look at one.
    const touched = [path.join(clone, 'a.txt'), path.join(clone, 'sub', 's.txt')];
    const was = touched.map((f) => readFileSync(f));
    // Of another size, and of the same: only then does git read the content, through a filter, to tell.
    for (const change of [(b: Buffer) => `${b}x\n`, (b: Buffer) => `${b}`.replace(/./, 'z')]) {
      for (const [i, f] of touched.entries()) writeFileSync(f, change(was[i]!));
      await run('ws-inspect.sh', ['--only=state', clones, clones, 'alpha']);
      await run('ws-snapshot.sh', [clones, 'T1', 'alpha=https://github.com/acme/alpha.git']); // the only kind with a thread mirror
      await run('ws-sync.sh', ['--only=forward', clones, 'alpha', 'main', remote]);
    }
    const origin = git(clone, 'config', 'remote.origin.url');
    for (const [i, f] of touched.entries()) writeFileSync(f, was[i]!);
    await run('ws-inspect.sh', [clones, clones, 'alpha'], '1\tnode_modules\n');
    const head = path.join(clone, '.git', 'refs', 'remotes', 'origin', 'HEAD');
    const planted = readFileSync(head);
    for (const url of [remote, lockedUrl]) {
      // A clone of another remote is left alone, so the clone says this one, unless its remote is what is planted.
      if ([remote, lockedUrl].includes(origin)) git(clone, 'config', 'remote.origin.url', url);
      const [, ok, b] = (await run('ws-sync.sh', ['--only=base', clones, 'alpha', '', url])).trim().split('\t');
      // The base as the host has it: from the definition, not known, and as the clone told it.
      for (const base of ['main', '', ok === 'ok' ? b! : '']) {
        for (const mode of ['fetch', 'refresh']) {
          writeFileSync(head, planted);
          await run('ws-syncall.sh', [mode, clones, '10'], `alpha\t${url}\t${base}\n`);
        }
        if (base) await run('ws-fetch.sh', [clones, 'alpha', url, base]);
      }
    }
    if ([remote, lockedUrl].includes(origin)) git(clone, 'config', 'remote.origin.url', remote);
    writeFileSync(head, planted);
    await run('ws-sync.sh', [clones, 'alpha', '', remote]);
    await run('ws-syncall.sh', ['forward', clones, '10'], `alpha\t${remote}\tmain\n`);
    await run('ws-sync.sh', [clones, 'alpha', 'main', remote]);
    await run('ws-forget.sh', [clones, 'sp/old', 'alpha']);
    expect(existsSync(ran) ? readFileSync(ran, 'utf8') : '').toBe('');
  }, 30_000); // some forty runs of a script
});

describe("the scripts still do their work without the clone's configuration", () => {
  const tip = () => git(seed, 'rev-parse', 'HEAD');

  it('ws-sync.sh fetches, prunes what is packed and fast-forwards the checkout', async () => {
    git(clone, 'pack-refs', '--all');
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

  it('an origin/HEAD that is no branch of origin is asked of the remote again', async () => {
    for (const bad of ['refs/remotes/origin/--all', 'refs/heads/main', 'refs/remotes/origin/a..b', 'refs/remotes/origin/a\tb']) {
      writeFileSync(path.join(clone, '.git', 'refs', 'remotes', 'origin', 'HEAD'), `ref: ${bad}\n`);
      expect(await run('ws-sync.sh', ['--only=base', clones, 'alpha', '', remote]), bad).toBe('alpha\tok\tmain\n');
    }
  });

  it("a branch or a tag called origin/main is not taken for the remote's", async () => {
    git(clone, 'branch', 'origin/main');
    git(clone, 'tag', 'origin/main');
    expect(await run('ws-sync.sh', [clones, 'alpha', 'main', remote])).toMatch(/^alpha\tok\tmoved\t/);
    expect(git(clone, 'rev-parse', 'HEAD')).toBe(tip());
  });

  it("a clone whose origin is not the definition's is left alone, and each script says so", async () => {
    const fork = path.join(root, 'fork.git');
    git(tmp, 'clone', '--quiet', '--bare', remote, fork);
    git(fork, 'branch', 'mine', 'main');
    git(clone, 'config', 'remote.origin.url', fork);
    git(clone, 'fetch', '--quiet', 'origin', 'mine');
    const refs = () => git(clone, 'for-each-ref', '--format=%(refname) %(objectname)');
    const was = refs();
    const why = `origin is not the definition's remote; clone left alone. If it is the same repository, renamed: git remote set-url origin ${remote}`;
    expect(await run('ws-sync.sh', ['--only=fetch', clones, 'alpha', '', remote])).toBe(`alpha\tfailed\t${why}\n`);
    expect(await run('ws-sync.sh', ['--only=forward', clones, 'alpha', 'main', remote])).toBe(`alpha\tfailed\t${why}\n`);
    expect(await run('ws-sync.sh', [clones, 'alpha', 'main', remote])).toBe(`alpha\tfailed\t${why}\n`);
    for (const mode of ['fetch', 'forward', 'refresh'])
      expect(await run('ws-syncall.sh', [mode, clones, '10'], `alpha\t${remote}\tmain\n`), mode).toBe(`alpha\tfailed\t${why}\n`);
    expect(await run('ws-fetch.sh', [clones, 'alpha', remote, 'main'])).toBe(`alpha\tfailed\t${why}\n`);
    expect(refs()).toBe(was);
    // Threads still start from it: its base is only read.
    expect(await run('ws-sync.sh', ['--only=base', clones, 'alpha', '', remote])).toBe('alpha\tok\tmain\n');
  });

  it('the same repository on GitHub under another spelling is still the definition\'s', async () => {
    const own = "origin is not the definition's remote";
    const url = 'https://github.invalid/Acme/alpha';
    for (const [origin, same] of [[`${url}.git`, true], [`${url}/`, true], ['https://github.invalid/acme/other', false]] as const) {
      git(clone, 'config', 'remote.origin.url', origin);
      expect((await run('ws-fetch.sh', [clones, 'alpha', url, 'main'])).includes(own), origin).toBe(!same);
    }
    const forward = () => run('ws-sync.sh', ['--only=forward', clones, 'alpha', 'main', 'https://github.com/Acme/alpha']);
    for (const origin of ['git@github.com:acme/alpha.git', 'ssh://git@github.com/acme/alpha', 'https://user@github.com/acme/alpha', 'https://u:p@www.github.com/acme/alpha.git', 'http://github.com/acme/alpha', 'git://github.com/acme/alpha.git']) {
      git(clone, 'config', 'remote.origin.url', origin);
      expect(await forward(), origin).not.toContain(own);
    }
    for (const origin of ['https://github.com.evil.example/acme/alpha', 'https://evil.example/github.com/acme/alpha', 'https://github.com/acme/alpha2']) {
      git(clone, 'config', 'remote.origin.url', origin);
      expect(await forward(), origin).toContain(own);
    }
  });

  it("what a person's own refspec fetched is not pruned, though the image's configuration prunes", async () => {
    expect(git(clone, 'config', '--get', 'fetch.prune')).toBe('true');
    git(clone, 'config', '--add', 'remote.origin.fetch', '+refs/pull/*/head:refs/remotes/origin/pr/*');
    git(clone, 'update-ref', 'refs/remotes/origin/pr/1', 'HEAD');
    await run('ws-syncall.sh', ['fetch', clones, '10'], `alpha\t${remote}\tmain\n`);
    await run('ws-sync.sh', [clones, 'alpha', 'main', remote]);
    expect(git(clone, 'rev-parse', 'origin/pr/1', 'origin/main').split('\n')).toEqual([git(template, 'rev-parse', 'HEAD'), tip()]);
  });

  it('a clone of one branch still fetches that branch only', async () => {
    rmSync(clone, { recursive: true });
    git(tmp, 'clone', '--quiet', '--single-branch', '--branch', 'main', remote, clone);
    git(seed, 'push', '--quiet', remote, 'HEAD:other');
    await run('ws-syncall.sh', ['fetch', clones, '10'], `alpha\t${remote}\tmain\n`);
    await run('ws-sync.sh', [clones, 'alpha', 'main', remote]);
    git(seed, 'push', '--quiet', remote, ':other');
    expect(git(clone, 'for-each-ref', '--format=%(refname)', 'refs/remotes')).not.toContain('other');
    expect(git(clone, 'rev-parse', 'origin/main')).toBe(tip());
  });

  it("a clone whose git directory leads into another clone is left alone, and so is the other", async () => {
    const beta = path.join(clones, 'beta');
    execFileSync('cp', ['-a', template, beta]);
    git(beta, 'branch', 'unpushed');
    const state = () => `${git(beta, 'for-each-ref')}\n${readFileSync(path.join(beta, '.git', 'config'), 'utf8')}`;
    const was = state();
    for (const [link, to] of [['refs/remotes/origin', 'refs/heads'], ['refs', 'refs'], ['logs', 'logs'], ['index', 'index'], ['config', 'config'], ['packed-refs', 'packed-refs']] as const) {
      rmSync(clone, { recursive: true, force: true });
      execFileSync('cp', ['-a', template, clone]);
      rmSync(path.join(clone, '.git', link), { recursive: true, force: true });
      symlinkSync(path.join(beta, '.git', to), path.join(clone, '.git', link));
      expect(await run('ws-sync.sh', [clones, 'alpha', 'main', remote]), link).toMatch(/^alpha\tfailed\tfatal: .* is a link/);
      expect(await run('ws-syncall.sh', ['fetch', clones, '10'], `alpha\t${remote}\tmain\n`), link).toMatch(/^alpha\tfailed\t/);
      expect(await run('ws-inspect.sh', ['--only=state', clones, clones, 'alpha']), link).toMatch(/^1\tok\tdirty\t/);
      expect(state(), link).toBe(was);
    }
  });

  it("a clone whose `.git` is a file that names another clone is left alone, and so is the other", async () => {
    const beta = path.join(clones, 'beta');
    execFileSync('cp', ['-a', template, beta]);
    git(beta, 'branch', 'sp/old');
    const was = git(beta, 'for-each-ref');
    const named = path.join(root, 'named');
    mkdirSync(named);
    writeFileSync(path.join(named, 'HEAD'), 'ref: refs/heads/main\n');
    writeFileSync(path.join(named, 'commondir'), `${beta}/.git\n`);
    const plants = [() => writeFileSync(path.join(clone, '.git'), `gitdir: ${named}\n`), () => (rmSync(clone, { recursive: true }), symlinkSync(beta, clone))];
    for (const plant of plants) {
      rmSync(path.join(clone, '.git'), { recursive: true, force: true });
      plant();
      const line = `alpha\t${remote}\tmain\n`;
      const outs = [
        await run('ws-forget.sh', [clones, 'sp/old', 'alpha']),
        await run('ws-fetch.sh', [clones, 'alpha', remote, 'main']),
        await run('ws-sync.sh', ['--only=fetch', clones, 'alpha', '', remote]),
        await run('ws-sync.sh', [clones, 'alpha', 'main', remote]),
      ];
      for (const mode of ['fetch', 'forward', 'refresh']) outs.push(await run('ws-syncall.sh', [mode, clones, '10'], line));
      expect(git(beta, 'for-each-ref')).toBe(was);
      for (const out of outs) expect(out).toMatch(/^alpha\tfailed\t.*no (git directory|clone) at /);
    }
  });

  it("a pipe where git reads objects or patterns costs no other clone its turn", async () => {
    execFileSync('cp', ['-a', template, path.join(clones, 'beta')]);
    const lines = `alpha\t${remote}\tmain\nbeta\t${remote}\tmain\n`;
    for (const file of ['objects/info/alternates', 'objects/pack/pack-1.idx', 'info/exclude', 'info/attributes']) {
      const f = path.join(clone, '.git', file);
      rmSync(f, { force: true });
      execFileSync('mkfifo', [f]);
      expect(await run('ws-syncall.sh', ['fetch', clones, '10'], lines), file).toMatch(/^alpha\tfailed\tfatal: .* is a link or no plain file.*\nbeta\tok\tmain\tfetched\t/);
      rmSync(f);
    }
    // One this script cannot see: the clone's git never answers. It ends by the helper's own limits, here three seconds
    // each: the fetch's, then one question's, and no other is asked.
    const out = quickly('*', 'ws-syncall.sh', ['fetch', clones, '3'], lines);
    expect(out).toMatch(/^alpha\tok\tmain\ttimeout\t\d+\tkept\t\tfetch: timed out; fatal: git gave no answer in 3 s\nbeta\tok\tmain\tfetched\t/);
  });

  it('a clone that borrows objects from another directory is left alone', async () => {
    writeFileSync(path.join(clone, '.git', 'objects', 'info', 'alternates'), `${template}/.git/objects\n`);
    expect(await run('ws-sync.sh', [clones, 'alpha', 'main', remote])).toMatch(/^alpha\tfailed\tfatal: .* borrows objects from another directory/);
    expect(await run('ws-inspect.sh', ['--only=state', clones, clones, 'alpha'])).toMatch(/^1\tok\tdirty\t/);
  });

  it("a pipe in what git keeps about a worktree is found, and costs no other clone its turn", async () => {
    execFileSync('cp', ['-a', template, path.join(clones, 'beta')]);
    git(clone, 'worktree', 'add', '--quiet', '-b', 'sp/k1', path.join(root, 'wt'));
    const lines = `alpha\t${remote}\tmain\nbeta\t${remote}\tmain\n`;
    for (const file of ['HEAD', 'gitdir']) {
      const f = path.join(clone, '.git', 'worktrees', 'wt', file);
      const was = readFileSync(f);
      rmSync(f);
      execFileSync('mkfifo', [f]);
      expect(await run('ws-syncall.sh', ['fetch', clones, '10'], lines), file).toMatch(/^alpha\tfailed\tfatal: .*worktrees\/wt\/\S+ is a link or no plain file.*\nbeta\tok\tmain\tfetched\t/);
      expect(await run('ws-forget.sh', [clones, 'sp/old', 'alpha']), file).toMatch(/^alpha\tfailed\t/);
      rmSync(f);
      writeFileSync(f, was);
    }
  });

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

  it('a split index is read, there and in a worktree, and is whole after a fast-forward', async () => {
    git(clone, 'config', 'core.splitIndex', 'true');
    git(clone, 'update-index', '--split-index');
    git(clone, 'worktree', 'add', '--quiet', '-b', 'sp/k1', path.join(root, 'wt'));
    git(path.join(root, 'wt'), 'update-index', '--split-index');
    expect((await run('ws-inspect.sh', ['--only=state', clones, root, 'wt'])).split('\t').slice(1, 4)).toEqual(['ok', 'clean', '0']);
    expect(await run('ws-sync.sh', [clones, 'alpha', 'main', remote])).toMatch(/^alpha\tok\tmoved\t[0-9a-f]+\t\n$/);
    expect(git(clone, 'status', '--porcelain', '--ignore-submodules')).toBe('');
    expect(git(clone, 'rev-parse', 'HEAD')).toBe(tip());
  });

  it('a sparse checkout stays sparse', async () => {
    git(clone, 'status'); // the copy's files have new times: git keeps what it cannot tell is unchanged
    git(clone, 'sparse-checkout', 'set', '--no-cone', '/.gitmodules');
    expect(existsSync(path.join(clone, 'a.txt'))).toBe(false);
    expect(await run('ws-sync.sh', [clones, 'alpha', 'main', remote])).toMatch(/^alpha\tok\tmoved\t/);
    expect(existsSync(path.join(clone, 'a.txt'))).toBe(false);
    expect(git(clone, 'status', '--porcelain', '--ignore-submodules')).toBe('');
  });

  it('a shallow clone is fetched and fast-forwarded', async () => {
    rmSync(clone, { recursive: true });
    git(tmp, 'clone', '--quiet', '--depth', '1', '--branch', 'main', `file://${remote}`, clone);
    commit(seed, 'shallow.txt', 'shallow\n');
    git(seed, 'push', '--quiet', remote, 'HEAD:main');
    expect(await run('ws-sync.sh', [clones, 'alpha', 'main', `file://${remote}`])).toMatch(/^alpha\tok\tmoved\t/);
    expect(git(clone, 'rev-parse', 'HEAD')).toBe(tip());
    expect(git(clone, 'rev-parse', '--is-shallow-repository')).toBe('true');
  });

  it("a session's lock on the index is respected", async () => {
    writeFileSync(path.join(clone, '.git', 'index.lock'), '');
    const was = git(clone, 'rev-parse', 'HEAD');
    expect(await run('ws-sync.sh', [clones, 'alpha', 'main', remote])).toMatch(/^alpha\tok\tkept\t.*index\.lock/);
    expect(git(clone, 'rev-parse', 'HEAD')).toBe(was);
  });

  it('a name with a tab or a line break adds no field and no line', async () => {
    for (const name of ['a\tb', 'a\n1\tok\tclean\t0']) {
      writeFileSync(path.join(clone, '.git', 'HEAD'), `ref: refs/heads/${name}\n`);
      const out = await run('ws-inspect.sh', ['--only=state', clones, clones, 'alpha']);
      expect(out.split('\n')).toHaveLength(2);
      expect(out.split('\t')).toHaveLength(6);
    }
  });

  it('ws-inspect.sh takes a directory called like an option for a path, and does not follow a submodule elsewhere', async () => {
    writeFileSync(path.join(clone, '.git', 'info', 'exclude'), '/--stdin\n');
    mkdirSync(path.join(clone, '--stdin'));
    expect(await run('ws-inspect.sh', ['--only=ignored', clones, clones, 'alpha'], '1\t--stdin\n')).toBe('1\tok\t-\t-\t-\t-\t1\n');
    // A submodule that is a link to the clone itself never ends.
    git(clone, 'update-index', '--add', '--cacheinfo', `160000,${tip()},me`);
    git(clone, 'commit', '--quiet', '-m', 'me');
    symlinkSync('.', path.join(clone, 'me'));
    git(clone, 'config', 'status.showUntrackedFiles', 'no');
    expect((await run('ws-inspect.sh', ['--only=state', clones, clones, 'alpha'])).split('\t')[2]).toBe('dirty');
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
