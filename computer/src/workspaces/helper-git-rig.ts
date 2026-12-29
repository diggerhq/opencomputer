// Test support for helper-git*.test.ts: a remote with a submodule, a fresh clone of it for each test (`clone`, in
// `clones`), and the scripts a helper runs, as they are or with short limits and a program that never answers.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, it, vi } from 'vitest';
import { configureAsRunner } from './as-runner.js';
import { hostScripts } from './script-runner.js';

export const tmp = mkdtempSync(path.join(tmpdir(), 'helper-git-'));
const gitconfig = path.join(tmp, 'gitconfig');
// On top of the session image's own /etc/gitconfig, which prunes on every fetch.
const imageConfig = path.resolve('deploy/image/gitconfig');
writeFileSync(gitconfig, `[include]\n\tpath = ${imageConfig}\n` + '[user]\n\tname = check\n\temail = check@localhost\n[init]\n\tdefaultBranch = main\n[protocol "file"]\n\tallow = always\n');
export const env = { PATH: process.env.PATH, HOME: tmp, GIT_CONFIG_GLOBAL: gitconfig, GIT_CONFIG_NOSYSTEM: '1' };
export const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

export const remote = path.join(tmp, 'remotes', 'alpha.git');
export const subRemote = path.join(tmp, 'remotes', 'sub.git');
export const seed = path.join(tmp, 'seed');
export const template = path.join(tmp, 'template');
export const ran = path.join(tmp, 'ran');
export const program = path.join(tmp, 'planted.sh');
/** As a remote's transport: it ends at once, where one that reads would wait for git as git waits for it. */
export const transport = path.join(tmp, 'transport.sh');
/** Asks for a password, as GitHub does for a private repository: where git turns to a credential helper. */
const locked = createServer((_, res) => void res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="x"' }).end());
export let lockedUrl = '';

let n = 0;
export let root: string;
export let clones: string;
export let clone: string;
// Many script runs in a case: the default five seconds depend on the machine's load.
vi.setConfig({ testTimeout: 30_000 });
export const run = (script: string, args: string[], stdin?: string) => hostScripts(clones).run(script, args, { stdin, timeoutMs: 20_000 });
/** The scripts with a limit of three seconds on each quick git and each read: enough for one that answers, on a loaded machine too. */
export const quickScripts = () => {
  const dir = path.join(root, 'bin');
  execFileSync('cp', ['-a', path.resolve('bin'), dir]);
  for (const f of readdirSync(dir).filter((x) => /^ws-.*\.sh$/.test(x))) writeFileSync(path.join(dir, f), readFileSync(path.join(dir, f), 'utf8').replace(/\bws_quick=[1-9]\d*/g, 'ws_quick=3').replace(/\btimeout [12]0 (head|cmp|cp|find|git config)\b/g, 'timeout 3 $1').replace('-le 20 ] || ws_max=20', '-le 3 ] || ws_max=3'));
  return dir;
};
/** A script with those limits, where a program never answers when an argument matches, as at a pipe it reads; `git` in `at` only. */
export const hanging = (program: string, arg: string, script: string, args: string[], input?: string, at = program === 'git' ? clone : '*') => {
  const slow = mkdtempSync(path.join(root, 'slow-'));
  writeFileSync(path.join(slow, program), `#!/bin/sh\nfor a in "$@"; do case $PWD:$a in ${at}:${arg}) exec sleep 30 ;; esac; done\nPATH=${env.PATH} exec ${program} "$@"\n`, { mode: 0o755 });
  rmSync(path.join(root, 'bin'), { recursive: true, force: true });
  return execFileSync('sh', [path.join(quickScripts(), script), ...args], { env: { ...env, PATH: `${slow}:${env.PATH}` }, encoding: 'utf8', input, timeout: 20_000 });
};
export const quickly = (command: string, script: string, args: string[], input?: string) => hanging('git', command, script, args, input);
export const commit = (dir: string, file: string, text: string) => {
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
