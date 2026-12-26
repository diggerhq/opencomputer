import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ForkFrom } from '../../protocol.js';
import { homePaths, threadForks } from './fork-thread.js';
import { mounts } from './mounts.js';
import type { AsRunner } from './podman.js';
import type { Bind } from './podman-args.js';
import { type SandboxRecord, sandboxRecords } from './records.js';
import { threadLocks } from './thread-lock.js';

const from: ForkFrom = { key: 'cs_a', sdkSessionId: '11111111-2222', harness: 'claude' };
const at = { createdAt: '2026-12-25T00:00:00.000Z', usedAt: '2026-12-25T00:00:00.000Z' };
const source: SandboxRecord = { id: '00000000000000aa', person: 'pat', key: 'cs_a', ...at, repos: { alpha: { branch: 'sp/cs_a', from: 'origin/main', base: 'x' }, beta: { branch: 'sp/cs_a', from: 'origin/main', base: 'x' } } };
const fork: SandboxRecord = { id: '00000000000000bb', person: 'pat', key: 'cs_b', ...at };

function rig(answer: string | Error) {
  const data = mkdtempSync(path.join(tmpdir(), 'fork-'));
  const as: AsRunner = { settled: async () => {}, run: async () => '', podman: async () => '' };
  const records = sandboxRecords(path.join(data, 'records'));
  records.write(source);
  records.write(fork);
  const runs: { person: string; binds: Bind[]; args: string[] }[] = [];
  const copy = threadForks({
    as, records, locks: threadLocks(), mounts: mounts({ as, root: '/opt/r1', dataDir: data }), dirs: async () => {}, runRoot: () => '/run/sp/sandbox/x' as never,
    helper: (person, binds) => ({
      clones: '/clones', workspace: () => '/workspace',
      run: async (_script, args) => {
        runs.push({ person, binds, args });
        if (answer instanceof Error) throw answer;
        return answer;
      },
    }),
  });
  return { copy, records, runs };
}

describe('a fork of a thread (work 196)', () => {
  it('copies in one helper, the source read-only, and the record says what it is prepared with', async () => {
    const t = rig('alpha\tok\tabc\t1\nbeta\tok\t-\t0\n.home\tok\t2\n');
    expect(await t.copy(fork, from)).toMatchObject({ fork: { repos: ['alpha'] } }); // beta's worktree was deleted
    expect(t.records.get(fork.id)?.fork).toEqual({ repos: ['alpha'] });
    expect(t.runs).toHaveLength(1);
    expect(t.runs[0].binds.filter((b) => !b.ro).map((b) => b.dst)).toEqual(['/home/agent']);
    expect(t.runs[0].args.slice(-2)).toEqual(['alpha', 'beta']);
  });

  it('is a new thread when anything of it failed, or its source is not this person\'s', async () => {
    for (const answer of [new Error('timed out'), 'alpha\tok\tabc\t1\nbeta\tfailed\tbad index\n', 'alpha\tok\tabc\t1\n']) {
      const t = rig(answer);
      expect(await t.copy(fork, from)).toEqual(fork);
      expect(t.records.get(fork.id)).not.toHaveProperty('fork');
    }
    const t = rig('.home\tok\t0\n');
    expect(await t.copy({ ...fork, person: 'sam' }, from)).not.toHaveProperty('fork');
    expect(await t.copy(fork, { ...from, sdkSessionId: '../../etc' })).not.toHaveProperty('fork');
    expect(t.runs).toEqual([]);
  });

  it('keeps every path the conversation names, and moves only Codex\'s home, which the session names', () => {
    const lines = (f: ForkFrom) => homePaths(f, 'cs_b').trim().split('\n').map((l) => l.split('\t'));
    const claude = lines(from);
    expect(claude[0]).toEqual(['.claude/projects/-workspace/11111111-2222.jsonl', '.claude/projects/-workspace/11111111-2222.jsonl']);
    expect(claude.every(([a, b]) => a === b)).toBe(true);
    const [codex, files] = lines({ ...from, harness: 'codex' });
    expect(codex[0]).toMatch(/^\.calvin\/codex\/.+\/sessions$/);
    expect(codex[0]).not.toBe(codex[1]);
    expect(files[0]).toBe(files[1]);
  });
});
