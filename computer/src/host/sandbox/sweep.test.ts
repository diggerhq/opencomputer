import { existsSync, mkdirSync, mkdtempSync, utimesSync } from 'node:fs';
import type net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ContainerInfo, Inventory } from './containers.js';
import type { SandboxRecord } from './records.js';
import { type SweepDeps, sandboxSweep } from './sweep.js';
import { threadLocks } from './thread-lock.js';

const A = 'aaaaaaaaaaaaaaaa';
const B = 'bbbbbbbbbbbbbbbb';
const C = 'cccccccccccccccc';
// An hour ahead of the clock: a directory this test makes has a change time the kernel set, and it must count as old.
const NOW = Date.now() + 3_600_000;
const OLD = NOW - 11 * 60_000;
const record = (id: string, usedAt = OLD): SandboxRecord => ({ id, person: 'p', key: `C1:${id}`, sessionId: `cs_${id}`, createdAt: '', usedAt: new Date(usedAt).toISOString() });
const box = (id: string, state = 'running', createdAt = OLD): ContainerInfo => ({ id, state, abi: '1', image: 'img', createdAt });

function rig(o: { inventory?: Partial<Inventory> | Error; records?: SandboxRecord[]; running?: string[]; sockets?: string[]; adopt?: (r: SandboxRecord) => Promise<unknown>; unread?: string[];
  answer?: (argv: string[]) => string | Error; remove?: boolean; over?: Partial<SweepDeps> } = {}) {
  const runDir = mkdtempSync(path.join(tmpdir(), 'sweep-'));
  const log: string[] = [];
  const events: { name: string; data: unknown }[] = [];
  const run = async (argv: string[]) => {
    log.push(argv.join(' '));
    const a = o.answer?.(argv) ?? '';
    if (a instanceof Error) throw a;
    return a;
  };
  const records = new Map((o.records ?? []).map((r) => [r.id, r]));
  const runRoot = (id: string) => path.join(runDir, id);
  const s = sandboxSweep({
    as: { settled: async () => {}, run, podman: (args) => run(['podman', ...args]) },
    tm: { emit: (name: string, f: { data: unknown }) => void events.push({ name, data: f.data }) } as never,
    records: { all: () => [...records.values()], get: (id) => records.get(id), unread: () => o.unread ?? [] },
    locks: threadLocks(),
    containers: {
      inventory: async () => {
        log.push('inventory');
        if (o.inventory instanceof Error) throw o.inventory;
        return { containers: [], volumes: [], foreign: [], ...o.inventory };
      },
      stop: async (id) => void log.push(`stop ${id}`),
      remove: async (id) => (log.push(`remove ${id}`), o.remove ?? true),
    },
    runDir, runRoot, dataDir: runDir,
    serveTokens: (_run, id, session) => (log.push(`tokens ${id} ${session()}`), { close: () => void log.push(`tokens closed ${id}`) }),
    dial: async (socket) => (log.push(`dial ${path.relative(runDir, socket)}`), (o.sockets ?? []).some((id) => socket === path.join(runRoot(id), 'runners', `${id}.sock`)) ? ({ destroy: () => {} } as net.Socket) : undefined),
    adopt: async (r) => (log.push(`adopt ${r.id} ${r.key}`), o.adopt?.(r)),
    running: (id) => (o.running ?? []).includes(id),
    now: () => NOW,
    ...o.over,
  });
  /** A run directory last touched at `at`. */
  const dir = (id: string, at = OLD) => {
    mkdirSync(runRoot(id));
    utimesSync(runRoot(id), at / 1000, at / 1000);
    return runRoot(id);
  };
  return { s, log, events, runRoot, dir, ran: (word: string) => log.filter((l) => l.includes(word)) };
}

describe('host restart', () => {
  it('takes back a running container as its record: token socket, checked dial, adopt; in that order', async () => {
    const t = rig({ inventory: { containers: [box(A)] }, records: [record(A)], sockets: [A] });
    expect([...(await t.s.reconcile())]).toEqual([A]);
    expect(t.log).toEqual(['inventory', `tokens ${A} cs_${A}`, `dial ${A}/runners/${A}.sock`, `adopt ${A} C1:${A}`]);
  });

  it('stops a running container whose record says its spare was never claimed: it is not taken back, whatever its runner would report', async () => {
    const t = rig({ inventory: { containers: [box(A)] }, records: [{ ...record(A), unclaimed: true }], sockets: [A] });
    expect((await t.s.reconcile()).size).toBe(0);
    expect(t.log).toEqual(['inventory', `stop ${A}`]);
  });

  it('stops a running container whose socket does not answer, or whose runner is not the record\'s; removes neither', async () => {
    const silent = rig({ inventory: { containers: [box(A)] }, records: [record(A)] });
    expect((await silent.s.reconcile()).size).toBe(0);
    expect(silent.log.slice(-2)).toEqual([`stop ${A}`, `tokens closed ${A}`]);
    const other = rig({ inventory: { containers: [box(A)] }, records: [record(A)], sockets: [A], adopt: () => Promise.reject(new Error('it reports another key')) });
    expect((await other.s.reconcile()).size).toBe(0);
    expect(other.log.slice(-3)).toEqual([`adopt ${A} C1:${A}`, `stop ${A}`, `tokens closed ${A}`]);
    expect(other.ran('remove')).toEqual([]);
  });
});

describe('sweep', () => {
  it('an id whose record file did not load has a record: its container, its home and its run directory stay, at the start and at every sweep', async () => {
    const t = rig({ inventory: { containers: [box(A), box(B, 'exited')], volumes: [{ id: A, createdAt: OLD }, { id: B, createdAt: OLD }, { id: C, createdAt: OLD }] }, unread: [A, B, C] });
    for (const id of [A, B, C]) t.dir(id);
    expect((await t.s.reconcile()).size).toBe(0);
    expect(t.log).toEqual(['inventory', `stop ${A}`]); // running with nobody who could take it back: stopped, as any other
    expect(await t.s.sweep()).toMatchObject({ containers: 0, volumes: 0, run_dirs: 0 });
    expect(t.ran('remove')).toEqual([]);
    expect(t.ran('volume rm')).toEqual([]);
    for (const id of [A, B, C]) expect(existsSync(t.runRoot(id))).toBe(true);
  });

  it('removes an old container with no record and no runner; never one with a record, a runner, or younger than 10 minutes', async () => {
    const D = 'dddddddddddddddd';
    const t = rig({ inventory: { containers: [box(A), box(B), box(C), box(D, 'exited', NOW - 9 * 60_000)] }, records: [record(B)], running: [C] });
    expect(await t.s.sweep()).toMatchObject({ containers: 1 });
    expect(t.ran('remove')).toEqual([`remove ${A}`]);
    expect(t.events).toEqual([{ name: 'sandbox.swept', data: { containers: 1, volumes: 0, run_dirs: 0, units: 0 } }]);
  });

  it('a home labelled as this host\'s goes without its run directory (a reboot empties /run); one labelled as another host\'s never; one without the label only with the directory', async () => {
    const [D, E, F, G] = ['dddddddddddddddd', 'eeeeeeeeeeeeeeee', 'ffffffffffffffff', '0000000000000000'];
    const vol = (id: string, mine?: boolean, createdAt = OLD) => ({ id, createdAt, ...(mine !== undefined && { mine }) });
    const t = rig({ inventory: { containers: [box(D, 'exited')], volumes: [vol(A, true), vol(B, false), vol(C), vol(D, true), vol(E, true), vol(F, true, NOW), vol(G, true)], foreign: [G] }, records: [record(D), record(E)] });
    t.dir(B); // even with a directory here, the label says whose it is
    expect(await t.s.sweep()).toMatchObject({ volumes: 1, containers: 0 });
    expect(t.ran('volume rm')).toEqual([`podman volume rm sp-home-${A}`]);
  });
});
