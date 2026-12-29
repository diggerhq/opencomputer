import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AsRunner } from './podman.js';
import type { SandboxRecord } from './records.js';

// Which files were synced and renamed, in order: a power cut is the one thing that tells a synced file from another.
const disk = vi.hoisted(() => ({ did: [] as string[], open: new Map<number, string>() }));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return {
    ...fs,
    openSync: (...a: Parameters<typeof fs.openSync>) => { const fd = fs.openSync(...a); disk.open.set(fd, String(a[0])); return fd; },
    fsyncSync: (fd: number) => { fs.fsyncSync(fd); disk.did.push(`sync ${disk.open.get(fd)}`); },
    renameSync: (from: string, to: string) => { fs.renameSync(from, to); disk.did.push(`rename ${to}`); },
    writeFileSync: (...a: Parameters<typeof fs.writeFileSync>) => { fs.writeFileSync(...a); if ((a[2] as { flush?: boolean } | undefined)?.flush) disk.did.push(`flushed ${a[0]}`); },
  };
});

// HOST_DATA is read when protocol.ts loads, so SP_DATA must be set first.
const data = mkdtempSync(path.join(os.tmpdir(), 'sp-bots-'));
process.env.SP_DATA = data;
const organization = path.join(data, 'acme.json');
process.env.SP_DEFINITION = organization;
const { botList, definitionOf, definitionText, saveBotList, stillNamed } = await import('../../workspaces/bot-definition.js');
const { mounts } = await import('./mounts.js');
const { sandboxRecords } = await import('./records.js');
const { sandboxBots } = await import('./bots.js');
const { log } = await import('../../log.js');

writeFileSync(organization, JSON.stringify({ repos: [{ name: 'secret', remote: 'https://github.com/acme/secret' }], rootFiles: { 'AGENTS.md': 'AGENTS.md' } }));

const BOT = 'bot-cs_abcdefgh12345678';
const repo = (name: string, owner = 'acme') => ({ name, remote: `https://github.com/${owner}/${name}` });
/** What a frame says of the bot's repositories. */
const list = (revision: unknown, repos: unknown) => ({ revision, repos });
const at = (...p: string[]) => path.join(data, 'people', ...p);
const make = (...p: string[]) => mkdirSync(at(...p), { recursive: true });
const file = (ext = 'json') => path.join(data, 'state', 'bots', `${BOT}.${ext}`);
const names = () => definitionOf({ dir: BOT }).repos.map((r) => r.name);
const line = { branch: 'sp/k', from: 'origin/main', base: 'abc' };

function rig(o: { fail?: boolean } = {}) {
  const as: AsRunner = {
    settled: async () => {}, run: async () => '',
    podman: async (args) => {
      expect(args.slice(0, 4)).toEqual(['unshare', 'rm', '-rf', '--']);
      if (o.fail) { // killed midway: part of the clone is gone
        rmSync(path.join(args[4], '.git'), { recursive: true, force: true });
        throw new Error('rm: failed');
      }
      for (const p of args.slice(4)) rmSync(p, { recursive: true, force: true });
      return '';
    },
  };
  const records = sandboxRecords(mkdtempSync(path.join(data, 'records-')));
  const record = (id: string, person: string): SandboxRecord => ({ id, person, key: 'k', createdAt: '2026-12-29T00:00:00.000Z', usedAt: '2026-12-29T00:00:00.000Z', repos: { alpha: line, beta: line } });
  records.write(record('00000000000000aa', BOT));
  records.write(record('00000000000000bb', 'slack-U1'));
  const changed: string[][] = [];
  /** Its first list, then the clones its sessions made of it, each with a file only the clone has. */
  const began = async (revision: number, names: string[]) => {
    await bots.follow(BOT, list(revision, names.map((n) => repo(n))));
    for (const n of names) make(BOT, 'ws', n, '.git'), make(BOT, 'wt', 'k', n), writeFileSync(at(BOT, 'ws', n, 'work'), '');
    records.write(record('00000000000000aa', BOT));
  };
  const bots = sandboxBots({ as, records, mounts: mounts({ as, root: '/opt/r1', dataDir: data }), running: () => true, definitionChanged: (ids) => void changed.push(ids) });
  return { bots, began, records, changed, o };
}

afterEach(() => vi.restoreAllMocks());
beforeEach(() => {
  for (const p of ['people', 'state']) rmSync(path.join(data, p), { recursive: true, force: true });
  for (const who of [BOT, 'slack-U1']) for (const name of ['alpha', 'beta']) make(who, 'ws', name, '.git'), make(who, 'wt', 'k', name);
});

describe("a published bot's folder", () => {
  it('has its own list as its definition, and never the organization\'s: not before the first list either', async () => {
    expect(definitionOf({ dir: BOT })).toMatchObject({ repos: [], rootFiles: {} });
    expect(definitionText(BOT)).not.toContain('secret');
    // Whatever else a frame says of a repository is not kept, and the host alone says when it is cloned.
    await rig().bots.follow(BOT, list(1, [{ ...repo('alpha'), branch: 'dev', role: 'memory', clone: 'eager', setup: ['make'], description: 'x' }]));
    const kept = [{ ...repo('alpha'), branch: 'dev', clone: 'lazy' }];
    expect(definitionOf({ dir: BOT }).repos).toEqual(kept);
    expect(JSON.parse(definitionText(BOT)!)).toEqual({ repos: kept });
    expect(definitionOf({ dir: 'slack-U1' }).repos).toEqual([repo('secret')]);
    expect(definitionText('slack-U1')).toContain('secret');
    expect(definitionText()).toBeUndefined(); // a spare: anyone's thread may take it
  });

  it('loses the clone, the registries and the record line of a repository that left the list; a person\'s stay', async () => {
    const t = rig();
    await t.began(1, ['alpha', 'beta']);
    expect(existsSync(at(BOT, 'ws', 'beta'))).toBe(true);
    await t.bots.follow(BOT, list(2, [repo('alpha')]));
    expect([existsSync(at(BOT, 'ws', 'beta')), existsSync(at(BOT, 'wt', 'k', 'beta')), existsSync(at(BOT, 'ws', 'alpha', '.git'))]).toEqual([false, false, true]);
    expect(Object.keys(t.records.get('00000000000000aa')!.repos!)).toEqual(['alpha']);
    expect(existsSync(at('slack-U1', 'ws', 'beta', '.git'))).toBe(true);
    expect(Object.keys(t.records.get('00000000000000bb')!.repos!)).toEqual(['alpha', 'beta']);
    await t.bots.follow(BOT, list(3, [repo('alpha')])); // a newer revision, the same repositories
    expect(t.changed).toEqual([['00000000000000aa'], ['00000000000000aa']]); // the bot's containers only, and only when it changed
  });

  it('loses a clone whose name now stands for another remote', async () => {
    const t = rig();
    await t.began(1, ['alpha']);
    await t.bots.follow(BOT, list(2, [repo('alpha', 'other')]));
    expect(existsSync(at(BOT, 'ws', 'alpha'))).toBe(false);
  });

  it('keeps the old list while a clone could not be removed, and removes it at the next start', async () => {
    const t = rig();
    await t.began(1, ['alpha', 'beta']);
    t.o.fail = true;
    await expect(t.bots.follow(BOT, list(2, [repo('alpha', 'other')]))).rejects.toThrow('rm: failed');
    expect(botList(BOT)).toMatchObject({ revision: 1, next: { revision: 2 }, removing: ['alpha', 'beta'] });
    expect(definitionOf({ dir: BOT }).repos).toEqual([]); // neither may be used: its clone may be half gone
    // The older list is not followed meanwhile: it would put back what the newer took away.
    await expect(t.bots.follow(BOT, list(1, [repo('alpha'), repo('beta')]))).rejects.toThrow('newer list');
    t.o.fail = false;
    await t.bots.follow(BOT, list(2, [repo('alpha', 'other')]));
    expect([existsSync(at(BOT, 'ws', 'alpha')), existsSync(at(BOT, 'ws', 'beta'))]).toEqual([false, false]);
  });

  it('keeps the newer list when an older one arrives after it', async () => {
    const t = rig();
    await t.began(2, ['alpha']);
    await t.bots.follow(BOT, list(1, [repo('alpha'), repo('beta')]));
    expect(definitionOf({ dir: BOT }).repos.map((r) => r.name)).toEqual(['alpha']);
    await expect(t.bots.follow(BOT, list(2, [repo('beta')]))).rejects.toThrow('both revision 2');
    expect(existsSync(at(BOT, 'ws', 'alpha', '.git'))).toBe(true);
  });

  it('removes a clone on neither list, one left half made too, and is not stopped by a directory that is no clone', async () => {
    const t = rig();
    await t.began(1, ['alpha']);
    make(BOT, 'ws', 'stray', '.git'), make(BOT, 'ws', '.half.cloning'), make(BOT, 'ws', '.cache'), make(BOT, 'ws', '.cloning');
    await t.bots.follow(BOT, list(1, [repo('alpha')])); // at any start, not only when the list changes
    expect(readdirSync(at(BOT, 'ws')).sort()).toEqual(['.cache', '.cloning', 'alpha']);
  });

  it('finishes a removal that died midway before the repository, listed again, is used', async () => {
    const t = rig();
    await t.began(1, ['alpha', 'beta']);
    t.o.fail = true;
    await expect(t.bots.follow(BOT, list(2, [repo('alpha')]))).rejects.toThrow('rm: failed');
    expect(existsSync(at(BOT, 'ws', 'beta', 'work'))).toBe(true); // half gone
    t.o.fail = false;
    await t.bots.follow(BOT, list(3, [repo('alpha'), repo('beta')]));
    expect([existsSync(at(BOT, 'ws', 'beta')), existsSync(at(BOT, 'ws', 'alpha', 'work'))]).toEqual([false, true]);
    expect(definitionOf({ dir: BOT }).repos.map((r) => r.name)).toEqual(['alpha', 'beta']);
    expect(botList(BOT)!.removing).toEqual([]);
  });

  it('is one list whatever its order, and one list per revision, also while that one waits', async () => {
    const t = rig();
    await t.began(1, ['alpha', 'beta']);
    await t.bots.follow(BOT, list(1, [repo('beta'), repo('alpha')]));
    expect(existsSync(at(BOT, 'ws', 'beta', 'work'))).toBe(true);
    t.o.fail = true;
    await expect(t.bots.follow(BOT, list(2, [repo('alpha')]))).rejects.toThrow('rm: failed');
    t.o.fail = false;
    await expect(t.bots.follow(BOT, list(2, [repo('beta')]))).rejects.toThrow('both revision 2');
  });

  it('ends on the newest of frames that arrive together', async () => {
    const t = rig();
    await t.began(1, ['alpha', 'beta']);
    await Promise.all([t.bots.follow(BOT, list(2, [repo('beta')])), t.bots.follow(BOT, list(4, [repo('alpha')])), t.bots.follow(BOT, list(3, [repo('alpha'), repo('beta')]))]);
    expect(definitionOf({ dir: BOT }).repos.map((r) => r.name)).toEqual(['alpha']);
    expect(existsSync(at(BOT, 'ws', 'beta'))).toBe(false);
  });

  it('has no repository while its list is damaged, and starts afresh from the next frame', async () => {
    const t = rig();
    await t.began(2, ['alpha']);
    const { repos } = botList(BOT)!;
    for (const text of ['', '{"repos":[]}', ...[['..'], [1], ['.cache'], ['a/b'], {}, 'alpha', null].map((removing) => JSON.stringify({ repos, revision: 2, removing }))]) {
      writeFileSync(file(), text);
      expect(definitionOf({ dir: BOT }).repos).toEqual([]);
    }
    await t.bots.follow(BOT, list(2, [repo('alpha')]));
    expect(definitionOf({ dir: BOT }).repos.map((r) => r.name)).toEqual(['alpha']);
    expect(existsSync(at(BOT, 'ws', 'alpha'))).toBe(false); // what it was a clone of is not known
  });

  it('lets no older list in after its list was damaged or lost, and none at all when nothing says which is the newest', async () => {
    const t = rig();
    await t.began(2, ['alpha']);
    await t.bots.follow(BOT, list(1, [])); // overtaken: what is known to be the newest stays
    for (const spoil of [() => writeFileSync(file(), '{'), () => rmSync(file())]) {
      spoil();
      await expect(t.bots.follow(BOT, list(1, [repo('alpha'), repo('beta')]))).rejects.toThrow('newer list');
      expect(names()).toEqual([]);
      await t.bots.follow(BOT, list(2, [repo('alpha')]));
      expect(names()).toEqual(['alpha']);
    }
    // One that is not in place yet counts too.
    make(BOT, 'ws', 'alpha', '.git');
    t.o.fail = true;
    await expect(t.bots.follow(BOT, list(3, []))).rejects.toThrow('rm: failed');
    t.o.fail = false;
    writeFileSync(file(), '{');
    await expect(t.bots.follow(BOT, list(2, [repo('alpha')]))).rejects.toThrow('newer list');
    for (const text of ['', '3 0', '-1\n', '99999999999999999999\n']) {
      writeFileSync(file('seen'), text);
      await expect(t.bots.follow(BOT, list(9, [repo('alpha')]))).rejects.toThrow(`${file('seen')} holds no revision`);
    }
    rmSync(file('seen'));
    await expect(t.bots.follow(BOT, list(9, [repo('alpha')]))).rejects.toThrow(`the list ${file()} is damaged`);
    rmSync(file()); // as the message says
    await t.bots.follow(BOT, list(3, [repo('beta')]));
    expect(names()).toEqual(['beta']);
  });

  it('keeps every clone under a list the release before wrote, and learns its revision', async () => {
    const t = rig();
    await t.began(2, ['alpha', 'beta']);
    rmSync(file('seen'));
    writeFileSync(file(), JSON.stringify({ repos: botList(BOT)!.repos, revision: 2, asked: 2 }));
    expect(names()).toEqual(['alpha', 'beta']);
    await t.bots.follow(BOT, list(2, [repo('alpha'), repo('beta')]));
    expect([existsSync(at(BOT, 'ws', 'alpha', 'work')), existsSync(at(BOT, 'ws', 'beta', 'work'))]).toEqual([true, true]);
    expect(Object.keys(t.records.get('00000000000000aa')!.repos!)).toEqual(['alpha', 'beta']);
    writeFileSync(file(), '{');
    await expect(t.bots.follow(BOT, list(1, []))).rejects.toThrow('newer list');
  });

  it('takes the newer of what its two files say, and mends the one that says less', async () => {
    const t = rig();
    await t.began(2, ['alpha']);
    writeFileSync(file('seen'), '3\n'); // seen, and the host died before the list was written
    await expect(t.bots.follow(BOT, list(2, [repo('alpha')]))).rejects.toThrow('revision 3; a frame brought 2');
    expect(readFileSync(file('seen'), 'utf8')).toBe('3\n');
    await t.bots.follow(BOT, list(3, [repo('alpha'), repo('beta')]));
    expect(names()).toEqual(['alpha', 'beta']);
    for (const text of ['1\n', '', '99999999999999999999\n']) {
      writeFileSync(file('seen'), text);
      await t.bots.follow(BOT, list(2, [repo('alpha')])); // overtaken by the list itself
      expect(names()).toEqual(['alpha', 'beta']);
      expect(readFileSync(file('seen'), 'utf8')).toBe('3\n');
    }
  });

  it('says loudly that a list was overtaken, with both revisions', async () => {
    const t = rig();
    await t.began(2, ['alpha']);
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    await t.bots.follow(BOT, list(1, [repo('beta')]));
    expect(warn.mock.calls).toEqual([[expect.stringMatching(/revision 2 .*older 1$/)]]);
  });

  it('goes on with the lists it has when this host\'s clock is behind', async () => {
    const t = rig();
    const now = 1_800_000_000_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    await t.began(now, ['alpha']);
    clock.mockReturnValue(now - 3_600_000);
    await t.bots.follow(BOT, list(now, [repo('alpha')]));
    await t.bots.follow(BOT, list(now - 1, [])); // overtaken
    expect(names()).toEqual(['alpha']);
    await expect(t.bots.follow(BOT, list(now + 1, []))).rejects.toThrow("ahead of this host's clock");
    expect(existsSync(at(BOT, 'ws', 'alpha', 'work'))).toBe(true);
  });

  it('writes the containers\' definition again when a removal ends under the same revision', async () => {
    const t = rig();
    await t.began(1, ['alpha']);
    saveBotList(BOT, { ...botList(BOT)!, removing: ['alpha'] });
    expect(names()).toEqual([]);
    await t.bots.follow(BOT, list(1, [repo('alpha')]));
    expect(names()).toEqual(['alpha']);
    expect(t.changed).toEqual([['00000000000000aa'], ['00000000000000aa']]);
  });

  it('is not kept from later lists by a wrong revision, however large', async () => {
    const t = rig();
    const now = 1_800_000_000_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    await t.began(now - 5000, ['alpha', 'beta']);
    for (const wrong of [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER - 1, now + 60_001]) await expect(t.bots.follow(BOT, list(wrong, []))).rejects.toThrow("ahead of this host's clock");
    expect(existsSync(at(BOT, 'ws', 'alpha', 'work'))).toBe(true);
    await t.bots.follow(BOT, list(now, [repo('alpha')])); // the platform's own next
    // The largest that is taken: the next list made after that minute is followed.
    await t.bots.follow(BOT, list(now + 60_000, []));
    clock.mockReturnValue(now + 60_001);
    await t.bots.follow(BOT, list(now + 60_001, [repo('beta')]));
    expect(names()).toEqual(['beta']);
  });

  it('finishes what was to be removed before a session starts from an overtaken frame', async () => {
    const t = rig();
    await t.began(2, ['alpha', 'beta']);
    make(BOT, 'ws', 'stray', '.git');
    t.o.fail = true;
    await expect(t.bots.follow(BOT, list(2, [repo('alpha'), repo('beta')]))).rejects.toThrow('rm: failed');
    expect(botList(BOT)).toMatchObject({ revision: 2, removing: ['stray'] });
    await expect(t.bots.follow(BOT, list(1, [repo('alpha')]))).rejects.toThrow('rm: failed');
    t.o.fail = false;
    await t.bots.follow(BOT, list(1, [repo('alpha')]));
    expect(botList(BOT)).toMatchObject({ revision: 2, removing: [] });
    expect([existsSync(at(BOT, 'ws', 'stray')), existsSync(at(BOT, 'ws', 'beta', 'work'))]).toEqual([false, true]);
  });

  it('has its list on the disk, the rename too, before anything acts on it', () => {
    disk.did.length = 0;
    saveBotList(BOT, { repos: [], revision: 1, removing: [] });
    expect(disk.did).toEqual([`flushed ${file()}.${process.pid}.tmp`, `rename ${file()}`, `sync ${path.dirname(file())}`]);
  });

  it('keeps the clone of a repository whose name ends as a half-made clone once did', async () => {
    const t = rig();
    await t.began(1, ['web.cloning']);
    await t.bots.follow(BOT, list(1, [repo('web.cloning')]));
    expect(existsSync(at(BOT, 'ws', 'web.cloning', 'work'))).toBe(true);
  });

  it('knows what a name no longer stands for; a person\'s is never taken away', async () => {
    await rig().began(1, ['alpha']);
    expect([repo('alpha'), repo('alpha', 'other'), repo('beta')].map((r) => stillNamed(BOT, r))).toEqual([true, false, false]);
    expect(stillNamed('slack-U1', repo('beta'))).toBe(true);
  });

  it("touches nothing in a folder that is not a bot's", async () => {
    for (const repos of [[repo('alpha')], undefined]) // said before the list is looked at
      await expect(rig().bots.follow('slack-U1', list(1, repos))).rejects.toThrow("not a published bot's folder");
    expect(readdirSync(at('slack-U1', 'ws')).sort()).toEqual(['alpha', 'beta']);
  });

  it('refuses a list no gateway may send, before it touches anything', async () => {
    const { bots } = rig();
    await expect(bots.follow(BOT, list(1, [{ name: 'alpha', remote: 'file:///data/people/slack-U1/ws/alpha' }]))).rejects.toThrow('plain HTTPS');
    await expect(bots.follow(BOT, list(2, [{ ...repo('alpha'), name: '../slack-U1' }]))).rejects.toThrow('bad name');
    await expect(bots.follow(BOT, list(3, [repo('alpha'), repo('alpha', 'other')]))).rejects.toThrow('duplicate name');
    await expect(bots.follow(BOT, list(4, Array.from({ length: 501 }, (_, i) => repo(`r${i}`))))).rejects.toThrow('at most 500');
    await expect(bots.follow(BOT, list(5, undefined))).rejects.toThrow('not an array');
    for (const revision of [undefined, '2', 1.5, -1, Number.NaN]) await expect(bots.follow(BOT, list(revision, [repo('alpha')]))).rejects.toThrow('without their revision');
    expect(existsSync(at(BOT, 'ws', 'beta', '.git'))).toBe(true);
  });
});
