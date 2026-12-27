// sp-rollback (deploy/vm/rollback.sh) and what self-update.sh makes of the
// release it refuses, on a scratch root: the real scripts, with systemctl,
// flock and curl stubbed.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const VM = path.resolve(import.meta.dirname, '../../deploy/vm');
const OLD = 'aaaaaaaaaaaa';
const NEW = 'bbbbbbbbbbbb';
let root = '';
let env: NodeJS.ProcessEnv = {};

/** A built release; `supersededAgo` (seconds) marks it replaced that long ago. */
function release(version: string, supersededAgo?: number): void {
  const dir = path.join(root, 'sp/releases', version);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.sp-ready'), '');
  if (supersededAgo !== undefined) {
    const marker = path.join(dir, '.sp-superseded');
    fs.writeFileSync(marker, '');
    const at = Date.now() / 1000 - supersededAgo;
    fs.utimesSync(marker, at, at);
  }
}
const current = () => path.basename(fs.readlinkSync(path.join(root, 'sp/current')));
const point = (version: string) => {
  fs.rmSync(path.join(root, 'sp/current'), { force: true });
  fs.symlinkSync(path.join(root, 'sp/releases', version), path.join(root, 'sp/current'));
};
const refused = () => (fs.existsSync(path.join(root, 'refused')) ? fs.readFileSync(path.join(root, 'refused'), 'utf8') : '');
const run = (script: string, ...args: string[]) => {
  const r = spawnSync('bash', [path.join(VM, script), ...args], { env, encoding: 'utf8' });
  return { status: r.status, out: r.stdout + r.stderr };
};

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-rollback-'));
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'systemctl'), `#!/bin/sh\necho "$*" >> "${root}/systemctl"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'flock'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  // The published version, for self-update.sh.
  fs.writeFileSync(path.join(bin, 'curl'), `#!/bin/sh\ncat "${root}/published"\n`, { mode: 0o755 });
  // What self-update.sh runs to update: here it only says it ran.
  fs.writeFileSync(path.join(root, 'boot.sh'), `echo "$CODE_ONLY $BOOTSTRAP_FETCH" > "${root}/updated"\n`);
  fs.writeFileSync(path.join(root, 'computer.env'), 'BOOTSTRAP_URL=https://storage.invalid/c/calvin-latest.bundle?sig=x\n');
  env = {
    PATH: `${bin}:${process.env.PATH}`,
    SP_ROOT: path.join(root, 'sp'),
    SP_REFUSED: path.join(root, 'refused'),
    SP_PROVISION_LOCK: path.join(root, 'lock'),
    SP_RUN: path.join(root, 'run'),
    CALVIN_COMPUTER_ENV: path.join(root, 'computer.env'),
    SP_BOOT_SCRIPT: path.join(root, 'boot.sh'),
  };
});
afterEach(() => root && fs.rmSync(root, { recursive: true, force: true }));

describe('sp-rollback', () => {
  it('goes back to the release replaced last, restarts the host agent and refuses the one it left', () => {
    release('cccccccccccc', 3600);
    release(OLD, 60);
    release(NEW);
    point(NEW);
    const r = run('rollback.sh');
    expect(r.out).toContain(`${NEW} -> ${OLD}`);
    expect(r.status).toBe(0);
    expect(current()).toBe(OLD);
    expect(fs.readFileSync(path.join(root, 'systemctl'), 'utf8')).toBe('restart slack-presence-host.service\n');
    expect(refused()).toBe(`${NEW}\n`);
    // As provision.sh leaves them: the release left is the replaced one now.
    expect(fs.existsSync(path.join(root, 'sp/releases', NEW, '.sp-superseded'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'sp/releases', OLD, '.sp-superseded'))).toBe(false);
  });

  it('goes to a named release by its first characters, and only when exactly one is built', () => {
    release(OLD, 60);
    release('aaaa11111111', 30);
    release(NEW);
    point(NEW);
    expect(run('rollback.sh', 'aaaa').status).toBe(1);
    expect(current()).toBe(NEW);
    expect(run('rollback.sh', 'aaaaa').status).toBe(0);
    expect(current()).toBe(OLD);
  });

  it('changes nothing when no replaced release is built here', () => {
    release(NEW);
    fs.mkdirSync(path.join(root, 'sp/releases/dddddddddddd')); // never finished building
    fs.writeFileSync(path.join(root, 'sp/releases/dddddddddddd/.sp-superseded'), '');
    point(NEW);
    const r = run('rollback.sh');
    expect(r.status).toBe(1);
    expect(current()).toBe(NEW);
    expect(fs.existsSync(path.join(root, 'systemctl'))).toBe(false);
    expect(refused()).toBe('');
  });

  it('lists the releases and forgets what is refused', () => {
    release(OLD, 60);
    release(NEW);
    point(NEW);
    run('rollback.sh');
    const list = run('rollback.sh', 'list').out;
    expect(list).toMatch(new RegExp(`^${OLD} \\(current\\)$`, 'm'));
    expect(list).toMatch(new RegExp(`^${NEW} \\(replaced .*\\) \\(refused\\)$`, 'm'));
    expect(run('rollback.sh', 'allow').status).toBe(0);
    expect(refused()).toBe('');
  });
});

describe('self-update.sh and a refused release', () => {
  beforeEach(() => {
    release(OLD, 60);
    release(NEW);
    point(NEW);
    run('rollback.sh');
  });

  it('does not pull the release this host was taken back from', () => {
    fs.writeFileSync(path.join(root, 'published'), `${NEW}\n`);
    const r = run('self-update.sh');
    expect(r.out).toContain(`published release ${NEW} was rolled back on this host`);
    expect(r.status).toBe(0);
    expect(refused()).toBe(`${NEW}\n`);
    expect(fs.existsSync(path.join(root, 'updated'))).toBe(false);
  });

  it('pulls a newer release, and forgets the refused one', () => {
    fs.writeFileSync(path.join(root, 'published'), 'eeeeeeeeeeee\n');
    const r = run('self-update.sh');
    expect(r.out).toContain(`updating Calvin: ${OLD} -> eeeeeeeeeeee`);
    expect(fs.readFileSync(path.join(root, 'updated'), 'utf8')).toBe('1 1\n');
    expect(refused()).toBe('');
  });
});
