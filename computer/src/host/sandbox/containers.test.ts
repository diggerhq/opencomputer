import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { type ContainersDeps, TIMEOUTS, containers } from './containers.js';
import { type AsRunner, PodmanError } from './podman.js';

const ID = '00aa11bb22cc33dd';
const rs = { id: ID, socket: '/s', version: 'v', session: { key: 'C1:1.1', forkPath: '/workspace' } } as never;
const record = { id: ID, person: 'p', key: 'C1:1.1', createdAt: '', usedAt: '' };

/** A fake runners' user: every command is recorded, `answer` says what it prints or throws. */
function rig(answer: (argv: string[]) => string | Error = () => '', over: Partial<ContainersDeps> = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'containers-'));
  const calls: { argv: string[]; timeoutMs: number; repeatable?: boolean }[] = [];
  const log: string[] = [];
  const run = async (argv: string[], o: { timeoutMs: number; repeatable?: boolean }) => {
    calls.push({ argv, timeoutMs: o.timeoutMs, ...(o.repeatable && { repeatable: true }) });
    log.push(argv.slice(0, 3).join(' '));
    const a = answer(argv);
    if (a instanceof Error) throw a;
    return a;
  };
  const as: AsRunner = { settled: async (ms) => void log.push(`settled ${ms ?? ''}`.trim()), run, podman: (args, o) => run(['podman', ...args], o) };
  const c = containers({
    as, runRoot: (id) => path.join(root, id), dataDir: '/data', root: '/opt/slack-presence/releases/r1', image: 'img:tag', abi: '1', modelSocket: '/run/oc-modelproxy/api.sock',
    start: async () => void log.push('start'), vars: () => ({ SP_VERSION: 'v1', PATH: '/host/bin' }), definition: () => undefined,
    serveTokens: (_run, id, session) => (log.push(`tokens ${id} ${session()}`), { close: () => void log.push('tokens closed') }),
    sleep: async () => {}, ...over,
  });
  return { c, calls, log, run: path.join(root, ID), find: (word: string) => calls.filter((x) => x.argv.join(' ').includes(word)) };
}
const fail = (stderr: string, timedOut = false) => new PodmanError('failed', timedOut ? undefined : 125, stderr, timedOut);

describe('containers', () => {
  it('up: the mounts are part of the start, given the pid; a container that could not get them is stopped', async () => {
    const t = rig((a) => (a[1] === 'inspect' ? '4242\n' : ''));
    const up = await t.c.up(ID, rs, record, async (pid) => void t.log.push(`mount ${pid}`));
    expect(t.log.slice(-2)).toEqual(['/usr/bin/systemctl --user is-active', 'mount 4242']);
    expect(up.mountMs).toBeGreaterThanOrEqual(0);
    expect((await t.c.up(ID, rs, record)).mountMs).toBeUndefined();
    const bad = rig((a) => (a[1] === 'inspect' ? '4242\n' : ''));
    await expect(bad.c.up(ID, rs, record, () => Promise.reject(new Error('sandbox-mount: refused')))).rejects.toThrow('sandbox-mount: refused');
    expect(bad.log.slice(-2)).toEqual(['podman stop --time', 'tokens closed']);
  });

  it('stop: rejects, in one line, when the unit is still active after its cgroup was killed', async () => {
    const cg = `/user.slice/user-1500.slice/user@1500.service/sp-runner-${ID}.service`;
    const realNow = Date.now;
    let now = realNow();
    Date.now = () => (now += 1000);
    try {
      const t = rig((a) => (a[1] === 'stop' ? fail('', true) : a.includes('show') ? `${cg}\n` : ''));
      const e = await t.c.stop(ID).catch((e) => e);
      expect(e).toBeInstanceOf(Error);
      expect(e.message).toBe(`container sp-runner-${ID} did not stop: its unit is still active after its cgroup was killed`);
    } finally {
      Date.now = realNow;
    }
  });

  it('recreate: the container alone goes; its home stays for the new one', async () => {
    const t = rig();
    await t.c.recreate(ID);
    expect(t.calls.map((x) => x.argv.slice(1, 3).join(' '))).toEqual(['rm --force', 'volume create', 'create --name']);
    expect(t.calls[0].argv).not.toContain('--volumes');
  });

  it('inventory: what Podman has under our label and names and on our run directories, 10 s each', async () => {
    const t = rig((a) => (a[1] === 'ps' ? ps() : a[1] === 'volume' ? vols : ''));
    const OTHER = 'ffee11bb22cc33dd';
    const ps = () => JSON.stringify([
      { Names: [`sp-runner-${ID}`], State: 'running', Labels: { 'sp.runner': ID, 'sp.abi': '1' }, Image: 'img:tag', Created: 1_700_000_000, Mounts: ['/home/agent', t.run] },
      { Names: ['other'], State: 'running', Labels: { 'sp.runner': ID }, Mounts: [t.run] }, // the label alone does not make it ours
      // Another host of this computer (another SP_RUN) made this one under the same Podman user: seen, never ours.
      { Names: [`sp-runner-${OTHER}`], State: 'running', Labels: { 'sp.runner': OTHER, 'sp.abi': '1' }, Mounts: ['/home/agent', `/run/elsewhere/sandbox/${OTHER}`] },
    ]);
    const [V1, V2, V3] = ['1111111111111111', '2222222222222222', '3333333333333333'];
    const at = '2026-11-12T10:00:00Z';
    const vols = JSON.stringify([
      { Name: `sp-home-${ID}`, CreatedAt: at, Labels: { 'sp.run': t.run } },
      { Name: `sp-home-${V1}`, CreatedAt: at, Labels: { 'sp.run': `/run/elsewhere/sandbox/${V1}` } }, // another host's
      { Name: `sp-home-${V2}`, CreatedAt: at, Labels: { 'sp.run': t.run } }, // another id's directory: not this host's for this id
      { Name: `sp-home-${V3}`, CreatedAt: at, Labels: {} }, // made before homes had the label
      { Name: 'unrelated' },
    ]);
    expect(await t.c.inventory()).toEqual({
      containers: [{ id: ID, state: 'running', abi: '1', image: 'img:tag', createdAt: 1_700_000_000_000 }],
      volumes: [{ id: ID, createdAt: Date.parse(at), mine: true }, { id: V1, createdAt: Date.parse(at), mine: false }, { id: V2, createdAt: Date.parse(at), mine: false }, { id: V3, createdAt: Date.parse(at) }],
      foreign: [OTHER],
    });
    expect(t.calls.every((x) => x.timeoutMs === TIMEOUTS.inventory)).toBe(true);
    await expect(rig(() => fail('', true)).c.inventory()).rejects.toThrow();
  });

  const info = { id: ID, state: 'running', abi: '1', image: '', createdAt: 0 };
  const at = { runRoot: (id: string) => `/r/${id}` };
  const ps = (state: string) => JSON.stringify([{ Names: [`sp-runner-${ID}`], State: state, Labels: { 'sp.runner': ID, 'sp.abi': '1' }, Mounts: [`/r/${ID}`] }]);

  it('stale: not a container that ended by itself since the inventory, nor one whose unit gave no answer', async () => {
    // Listed as running, then it exited (its idle exit, say): the unit is inactive and Podman says exited by now.
    const ended = rig((a) => (a.includes('is-active') ? fail('') : a[1] === 'ps' ? ps('exited') : ''), at);
    expect(await ended.c.stale(info)).toBe(false);
    const gone = rig((a) => (a.includes('is-active') ? fail('') : a[1] === 'ps' ? '[]' : ''));
    expect(await gone.c.stale(info)).toBe(false);
    await expect(rig((a) => (a.includes('is-active') ? fail('', true) : '')).c.stale(info)).rejects.toMatchObject({ timedOut: true });
  });
});
