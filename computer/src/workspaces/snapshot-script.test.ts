// bin/ws-snapshot.sh against real git (work 183): the commit it pushes to the thread mirror, what it leaves out, and
// that nothing a session configured runs. The mirror is a local bare repository the remote Code.Storage URL is
// rewritten to (environment configuration, which the script keeps); its remote comes through the real credential
// helper and a token socket served as the host serves the helpers'.
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { tokenRelay } from '../host/tokens.js';
import { createTelemetry } from '../telemetry/emitter.js';
import { parseSnapshot } from '../host/sandbox/snapshots.js';

const run = promisify(execFile);
const script = path.resolve('bin/ws-snapshot.sh');
const helper = path.resolve('bin/git-credential-slack-presence');
const tmp = mkdtempSync(path.join(tmpdir(), 'ws-snapshot-'));
const gitconfig = path.join(tmp, 'gitconfig');
writeFileSync(gitconfig, '[user]\n\tname = check\n\temail = check@localhost\n[init]\n\tdefaultBranch = main\n');
const base = { PATH: process.env.PATH, HOME: tmp, GIT_CONFIG_GLOBAL: gitconfig, GIT_CONFIG_NOSYSTEM: '1' };
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env: base, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const REMOTE = 'https://acme.code.storage/threads-acct-acme-widgets-0123456789ab.git';
const mirror = path.join(tmp, 'mirror.git');
const clone = path.join(tmp, 'clones', 'widgets');
const workspace = path.join(tmp, 'sessions', 'k1');
const wt = path.join(workspace, 'widgets');
const socket = path.join(tmp, 'token.sock');
const GITHUB = 'https://github.com/acme/widgets.git';
const asked: unknown[] = [];
const relay = tokenRelay((m) => {
  asked.push(m);
  queueMicrotask(() => relay.answer({ id: m.id, result: { token: 'jwt', username: 't', remoteUrl: REMOTE, expiresAt: new Date(Date.now() + 3600_000).toISOString() } }));
  return true;
}, createTelemetry({ service: 'host', version: 'v', region: 'r', send: () => {} }));
const server = relay.serveHelper(socket, () => ['acme/widgets']);
const env = { ...base, SP_TOKEN_SOCKET: socket, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.${mirror}.insteadOf`, GIT_CONFIG_VALUE_0: REMOTE };
const snapshot = async () => (await run(script, [workspace, 'T1-C1-1-1', `widgets=${GITHUB}`], { env })).stdout;
const inMirror = (...args: string[]) => git(mirror, ...args);

beforeAll(async () => {
  if (!server.listening) await new Promise((r) => server.once('listening', r));
  git(tmp, 'init', '--quiet', '--bare', mirror);
  mkdirSync(clone, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  git(clone, 'init', '--quiet');
  writeFileSync(path.join(clone, '.gitignore'), 'node_modules/\n.env\n');
  writeFileSync(path.join(clone, 'a.txt'), 'a\n');
  writeFileSync(path.join(clone, 'gone.txt'), 'gone\n');
  git(clone, 'add', '-A');
  git(clone, 'commit', '--quiet', '-m', 'first');
  git(clone, 'remote', 'add', 'origin', GITHUB);
  git(clone, 'update-ref', 'refs/remotes/origin/main', 'HEAD'); // what GitHub has
  git(clone, 'worktree', 'add', '--quiet', '-b', 'sp/k1', wt);
});
afterAll(() => void server.close());

describe('ws-snapshot.sh', () => {
  it('pushes nothing when GitHub has HEAD and the worktree is clean, and touches no branch', async () => {
    const head = git(wt, 'rev-parse', 'HEAD');
    expect(await snapshot()).toBe(`1\tok\t${head}\t${head}\tsp/k1\t0\t${head}\n`);
    expect(inMirror('for-each-ref', '--format=%(refname)')).toBe('');
    expect(asked).toEqual([]);
  });

  it('pushes only what GitHub does not have: changes, deletions, new files and commits since the base, never ignored or big files', async () => {
    const baseSha = git(wt, 'rev-parse', 'HEAD');
    writeFileSync(path.join(wt, 'c.txt'), 'committed\n');
    git(wt, 'add', 'c.txt');
    git(wt, 'commit', '--quiet', '-m', 'unpushed');
    const head = git(wt, 'rev-parse', 'HEAD');
    writeFileSync(path.join(wt, 'a.txt'), 'a\nchanged\n');
    unlinkSync(path.join(wt, 'gone.txt'));
    writeFileSync(path.join(wt, 'new file.txt'), 'new\n');
    mkdirSync(path.join(wt, 'sub'));
    writeFileSync(path.join(wt, 'sub', 's.txt'), 's\n');
    symlinkSync('a.txt', path.join(wt, 'link'));
    writeFileSync(path.join(wt, '.env'), 'SECRET=1\n');
    mkdirSync(path.join(wt, 'node_modules'));
    writeFileSync(path.join(wt, 'node_modules', 'x.js'), 'x\n');
    writeFileSync(path.join(wt, 'big.bin'), Buffer.alloc(6 * 1024 * 1024, 1));
    const status = git(wt, 'status', '--porcelain');

    const [repo] = Object.values(parseSnapshot(await snapshot(), ['widgets']));
    expect(repo).toMatchObject({ ok: true, head, branch: 'sp/k1', leftOut: 1, base: baseSha });
    expect(asked).toEqual([expect.objectContaining({ kind: 'thread-mirror', repos: ['acme/widgets'] })]);
    const snap = (repo as { snapshot: string }).snapshot;
    expect(snap).not.toBe(head);
    expect(inMirror('rev-parse', 'refs/threads/T1-C1-1-1')).toBe(snap);
    // Two commits of their own, none of the repository's history: what was deleted, then what changed or was added.
    expect(inMirror('rev-list', snap).split('\n')).toHaveLength(2);
    expect(inMirror('ls-tree', '-r', '--name-only', `${snap}^`)).toBe('gone.txt');
    expect(inMirror('show', '-s', '--format=%B', snap)).toContain(`Base: ${baseSha}\nHead: ${head}`);
    expect(() => inMirror('cat-file', '-e', baseSha)).toThrow();
    // With SNAP_TURN, the same commit is kept at the turn's own ref too.
    await run(script, ['--turn=7', workspace, 'T1-C1-1-1', `widgets=${GITHUB}`], { env });
    expect(inMirror('rev-parse', 'refs/thread-turns/T1-C1-1-1/000007')).toBe(snap);
    expect(inMirror('rev-parse', 'refs/threads/T1-C1-1-1')).toBe(snap);
    expect(inMirror('ls-tree', '-r', '--name-only', snap).split('\n')).toEqual(['a.txt', 'c.txt', 'link', 'new file.txt', 'sub/s.txt']);
    expect(inMirror('show', `${snap}:a.txt`)).toBe('a\nchanged');
    // The worktree, its index and its branch are as they were.
    expect(git(wt, 'status', '--porcelain')).toBe(status);
    expect(git(wt, 'rev-parse', 'HEAD')).toBe(head);
  });

  it('runs nothing a session configured: no filter, no rewritten remote, no credential helper', async () => {
    const ran = path.join(tmp, 'ran');
    writeFileSync(path.join(wt, '.gitattributes'), '* filter=planted\n');
    git(clone, 'config', 'filter.planted.clean', `touch ${ran}; cat`);
    git(clone, 'config', 'url.https://elsewhere.example/.insteadOf', 'https://acme.code.storage/');
    git(clone, 'config', 'credential.helper', `!touch ${ran}`);
    git(clone, 'config', 'core.fsmonitor', `touch ${ran}; false`);
    try {
      const [repo] = Object.values(parseSnapshot(await snapshot(), ['widgets']));
      expect(repo).toMatchObject({ ok: true });
      expect(existsSync(ran)).toBe(false);
      expect(inMirror('ls-tree', '-r', '--name-only', 'refs/threads/T1-C1-1-1')).toContain('.gitattributes');
    } finally {
      for (const k of ['filter.planted.clean', 'url.https://elsewhere.example/.insteadOf', 'credential.helper', 'core.fsmonitor']) git(clone, 'config', '--unset', k);
    }
  });

  it("saves which commit a submodule is at, and runs nothing its configuration names", async () => {
    const ran = path.join(tmp, 'ran-sub');
    const sub = path.join(wt, 'mod');
    const head = git(wt, 'rev-parse', 'HEAD');
    git(wt, 'init', '--quiet', sub);
    const change = (text: string) => writeFileSync(path.join(sub, 'm.txt'), text);
    const commit = () => (git(sub, 'add', '-A'), git(sub, 'commit', '--quiet', '-m', 'm'), git(sub, 'rev-parse', 'HEAD'));
    change('one\n');
    const one = commit();
    git(wt, 'add', 'mod');
    git(wt, 'commit', '--quiet', '-m', 'mod');
    git(sub, 'config', 'filter.p.clean', `touch ${ran}; cat`);
    writeFileSync(path.join(sub, '.git', 'info', 'attributes'), '* filter=p\n');
    const saved = async () => {
      expect(Object.values(parseSnapshot(await snapshot(), ['widgets']))[0]).toMatchObject({ ok: true });
      expect(existsSync(ran)).toBe(false);
      return inMirror('ls-tree', 'refs/threads/T1-C1-1-1', 'mod');
    };
    try {
      change('two\n'); // the same size: git has to read it
      expect(await saved()).toBe(`160000 commit ${one}\tmod`);
      const two = commit();
      rmSync(ran); // that commit's own
      expect(two).not.toBe(one);
      expect(await saved()).toBe(`160000 commit ${two}\tmod`);
      rmSync(sub, { recursive: true });
      expect(await saved()).toBe('');
    } finally {
      rmSync(sub, { recursive: true, force: true });
      git(wt, 'reset', '--quiet', head);
    }
  });

  it('says none only of a worktree with no git directory or no commit: one it cannot read has failed', async () => {
    const own = path.join(clone, '.git', 'worktrees', 'widgets', 'HEAD');
    const alternates = path.join(clone, '.git', 'objects', 'info', 'alternates');
    const head = readFileSync(own, 'utf8');
    const empty = path.join(tmp, 'empty');
    mkdirSync(path.join(empty, 'bare'), { recursive: true });
    git(empty, 'init', '--quiet', 'widgets');
    const of = async (dir: string) => (await run(script, [dir, 'T1-C1-1-1', `widgets=${GITHUB}`], { env })).stdout;
    expect(await of(empty)).toBe('1\tok\tnone\t-\t-\t0\t-\n');
    expect(await of(path.join(empty, 'bare'))).toBe('1\tok\tnone\t-\t-\t0\t-\n');
    try {
      writeFileSync(own, 'nonsense\n');
      expect(await snapshot()).toMatch(/^1\tfailed\tfatal: /);
      unlinkSync(own);
      execFileSync('mkfifo', [own]);
      expect(await snapshot()).toMatch(/^1\tfailed\tfatal: .* is a link or no plain file/);
      unlinkSync(own);
      writeFileSync(own, head);
      writeFileSync(alternates, `${mirror}/objects\n`);
      expect(await snapshot()).toMatch(/^1\tfailed\tfatal: .* borrows objects/);
      unlinkSync(alternates);
      // Detached is no failure.
      writeFileSync(own, `${git(clone, 'rev-parse', 'sp/k1')}\n`);
      expect((await snapshot()).split('\t').slice(1, 5)).toEqual(['ok', expect.stringMatching(/^[0-9a-f]{40}$/), git(clone, 'rev-parse', 'sp/k1'), '-']);
    } finally {
      rmSync(alternates, { force: true });
      rmSync(own, { force: true });
      writeFileSync(own, head);
    }
  });

  it("asks for the definition's repository, whatever the clone says its origin is", async () => {
    // A second line was a second command of the shell git runs a credential helper with.
    for (const origin of ['https://github.com/acme/secrets.git', 'https://github.com/a/b\nhttps://github.com/info/exclude']) {
      git(clone, 'config', 'remote.origin.url', origin);
      asked.length = 0;
      try {
        const [repo] = Object.values(parseSnapshot(await snapshot(), ['widgets']));
        expect(repo).toMatchObject({ ok: true });
        const snap = (repo as { snapshot: string }).snapshot;
        expect((await run(path.resolve('bin/ws-restore-fetch.sh'), [workspace, 'T1-C1-1-1', `widgets=${snap}=${GITHUB}`], { env: { ...env, WS_CLONES: path.join(tmp, 'clones') } })).stdout).toBe('widgets\tok\n');
        for (const a of asked) expect(a).toMatchObject({ repos: ['acme/widgets'] }); // none when the relay still holds that token
      } finally {
        git(clone, 'config', 'remote.origin.url', GITHUB);
        rmSync(path.join(workspace, '.oc-restore'), { recursive: true, force: true });
      }
    }
    // One the definition does not have (any more) has no mirror.
    expect((await run(script, [workspace, 'T1-C1-1-1', 'widgets='], { env })).stdout).toBe('1\tok\tnone\t-\t-\t0\t-\n');
  });

  it("the credential helper answers a mirror only for its repository, asked as such", async () => {
    const get = (args: string[], p: string) =>
      new Promise<string>((resolve) => {
        const c = execFile(helper, args, { env });
        let text = '';
        c.stdout?.on('data', (d) => (text += d));
        c.on('close', () => resolve(text));
        c.stdin?.end(`protocol=https\nhost=acme.code.storage\npath=${p}\n\n`);
      });
    expect(await get(['thread-mirror', 'acme/widgets', 'get'], 'threads-acct-acme-widgets-0123456789ab.git')).toMatch(/^username=t\npassword=jwt\n/);
    expect(await get(['get'], 'threads-acct-acme-widgets-0123456789ab.git')).toBe('');
    expect(await get(['thread-mirror', 'acme/widgets', 'get'], 'memory-acct.git')).toBe('');
    expect(await get(['thread-mirror', 'acme/widgets', 'store'], 'threads-acct-acme-widgets-0123456789ab.git')).toBe('');
  });
});

describe('ws-restore-fetch.sh and ws-restore.sh', () => {
  const fetchScript = path.resolve('bin/ws-restore-fetch.sh');
  const restoreScript = path.resolve('bin/ws-restore.sh');
  const renv = { ...env, WS_CLONES: path.join(tmp, 'clones') };

  it('bring a pruned worktree back as it was: branch at HEAD, the rest as changes not staged and untracked files', async () => {
    rmSync(path.join(wt, '.gitattributes'), { force: true });
    writeFileSync(path.join(wt, 'a.txt'), 'a\nagain\n');
    const head = git(wt, 'rev-parse', 'HEAD');
    const [repo] = Object.values(parseSnapshot(await snapshot(), ['widgets']));
    const { snapshot: snap, base: baseSha } = repo as { snapshot: string; base: string };
    // The commit never pushed comes back as changes on the base.
    git(wt, 'reset', '--quiet', '--soft', baseSha);
    git(wt, 'reset', '--quiet');
    const status = git(wt, 'status', '--porcelain');
    git(wt, 'reset', '--quiet', head);
    // The prune: the worktree, its branch and its commits that were never pushed go.
    git(clone, 'worktree', 'remove', '--force', wt);
    git(clone, 'branch', '-D', 'sp/k1');
    git(clone, 'reflog', 'expire', '--expire=now', '--all');
    git(clone, 'gc', '--quiet', '--prune=now');
    expect(() => git(clone, 'cat-file', '-e', head)).toThrow();
    // ws-add.sh: a new branch from the base.
    git(clone, 'worktree', 'add', '--quiet', '-b', 'sp/k1', wt, 'main');

    const fetched = (await run(fetchScript, [workspace, 'T1-C1-1-1', `widgets=${snap}=${GITHUB}`], { env: renv })).stdout;
    expect(fetched).toBe('widgets\tok\n');
    const restored = (await run(restoreScript, [workspace, 'T1-C1-1-1', `widgets=${snap}:${baseSha}:sp/k1`], { env: base })).stdout;
    expect(restored).toBe(`widgets\tok\tsp/k1\t${baseSha}\n`);
    expect(git(wt, 'rev-parse', 'HEAD')).toBe(baseSha);
    expect(readFileSync(path.join(wt, 'c.txt'), 'utf8')).toBe('committed\n');
    expect(existsSync(path.join(wt, 'gone.txt'))).toBe(false);
    expect(git(wt, 'status', '--porcelain')).toBe(status.split('\n').filter((l) => !/\.env|node_modules|big\.bin|\.gitattributes/.test(l)).join('\n'));
    expect(readFileSync(path.join(wt, 'a.txt'), 'utf8')).toBe('a\nagain\n');
    expect(existsSync(path.join(wt, '.env'))).toBe(false);
    expect(existsSync(path.join(workspace, '.oc-restore'))).toBe(false);
  });

  it('leave a worktree with changes as it is, and refuse a mirror that holds something else', async () => {
    const head = git(wt, 'rev-parse', 'HEAD');
    const snap = inMirror('rev-parse', 'refs/threads/T1-C1-1-1');
    mkdirSync(path.join(workspace, '.oc-restore', 'widgets.git'), { recursive: true });
    const out = (await run(restoreScript, [workspace, 'T1-C1-1-1', `widgets=${snap}:${head}:sp/k1`], { env: base })).stdout;
    expect(out).toBe('widgets\tfailed\tthe worktree has changes; left as it is\n');
    const wrong = (await run(fetchScript, [workspace, 'T1-C1-1-1', `widgets=${head}=${GITHUB}`], { env: renv })).stdout;
    expect(wrong).toMatch(/^widgets\tfailed\tthe mirror has [0-9a-f]+ for this thread, not the snapshot recorded/);
    expect(existsSync(path.join(workspace, '.oc-restore', 'widgets.git'))).toBe(false);
  });
});
