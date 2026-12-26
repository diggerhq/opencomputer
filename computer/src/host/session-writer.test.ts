import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { JournalEvent } from '../protocol.js';
import { mintId } from '../session-ids.js';
import { ensureSessionJournalDir, journalPath } from '../api/journal.js';
import { ANN, askOf, assertEvent, openLog, subagentOf, tempSession, turn } from '../api/testing.js';
import { scanJournals } from './session-writer.js';

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const owner = { id: 'usr_ann', name: 'Ann', email: null };

const types = (es: JournalEvent[]) => es.map((e) => e.type);

describe('scanJournals', () => {
  it('settles what a dead runner left open, skips locked journals, and is a no-op the second time', async () => {
    const t = tempSession();
    cleanups.push(t.cleanup);
    const log = await openLog(t.file, t.sessionId);
    log.append('session.status_changed', { from: null, to: 'running' }, { actor: null });
    const done = turn(log);
    const live = mintId('tn');
    log.append('message.received', { input: 'work', ifBusy: 'queue', delivery: 'started', interruptedTurnIds: [], declinedAskIds: [], attachments: [], surfaceId: null }, { turnId: live, actor: ANN });
    log.append('turn.started', { model: null, effort: null, mode: null, trigger: 'message', subagentId: null }, { turnId: live, actor: ANN });
    log.append('tool.started', { subagentId: null, toolName: 'Bash', callId: 'c1', parentCallId: null, title: 'ls', input: {}, inputTruncated: false }, { turnId: live, actor: ANN });
    const queued = mintId('tn');
    log.append('turn.queued', { position: 1, trigger: 'message', subagentId: null }, { turnId: queued, actor: ANN });
    const s = subagentOf(t.sessionId, live);
    log.append('subagent.started', { subagent: s }, { turnId: live, actor: ANN });
    const a = askOf(t.sessionId, live);
    log.append('ask.opened', { ask: a }, { turnId: live, actor: ANN });

    // A second, locked journal (a running runner's) is skipped.
    const other = mintId('cs');
    ensureSessionJournalDir(t.dir, other);
    const held = await openLog(journalPath(t.dir, other), other);
    turn(held);
    cleanups.push(() => held.release());
    const before = log.lastSeq;
    await log.release();

    const dir = path.join(t.dir, 'journals');
    const r1 = await scanJournals(dir, { owner });
    const mine = r1.find((r) => r.sessionId === t.sessionId);
    expect(r1.find((r) => r.sessionId === other)?.skipped).toBe('locked');
    expect(mine?.closedTurns.sort()).toEqual([live, queued].sort());

    const after = await openLog(t.file, t.sessionId, { lastSeq: mine!.lastSeq });
    const added = after.journal.read(before, 100);
    for (const e of added) assertEvent(e);
    expect(types(added)).toEqual(['subagent.ended', 'ask.closed', 'tool.failed', 'turn.failed', 'turn.failed', 'runtime.suspended', 'session.status_changed']);
    expect(added.find((e) => e.type === 'tool.failed')?.data).toMatchObject({ callId: 'c1', settledBy: 'turn.failed' });
    expect(after.fold.subagent(s.id)).toMatchObject({ status: 'failed', error: { code: 'runtime_lost' } });
    expect(after.fold.ask(a.id)?.status).toBe('interrupted');
    expect(after.fold.turn(done)?.status).toBe('completed');
    expect(after.fold.turn(live)).toMatchObject({ status: 'failed', error: { code: 'runtime_lost' } });
    expect(after.fold.status).toBe('suspended');
    await after.release();

    const r2 = await scanJournals(dir, { owner });
    expect(r2.find((r) => r.sessionId === t.sessionId)).toMatchObject({ closedTurns: [], lastSeq: mine!.lastSeq });
  });
});
