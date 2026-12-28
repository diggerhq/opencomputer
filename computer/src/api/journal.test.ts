import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ApiActor } from '../protocol.js';
import { mintId } from '../session-ids.js';
import { ensureSessionJournalDir, Journal, journalPath, readJournalFile } from './journal.js';

const ann: ApiActor = { id: 'usr_ann', name: null, via: 'api', client: 'test/1' };
let dir: string;
let sid: string;
let file: string;
const open: Journal[] = [];
const take = async (o: Partial<Parameters<typeof Journal.open>[1]> = {}) => {
  const j = await Journal.open(file, { sessionId: sid, epoch: 1, lastSeq: 0, ...o });
  open.push(j);
  return j;
};
const status = (j: Journal, from: string | null, to: string) => j.append('session.status_changed', { from, to }, { actor: ann });

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'journal-'));
  sid = mintId('cs');
  file = journalPath(dir, sid);
  ensureSessionJournalDir(dir, sid);
});
afterEach(async () => {
  for (const j of open.splice(0)) await j.release();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('a journal its session could have replaced (work 103, trust rule 4)', () => {
  const epochLine = (sessionId: string, epoch = 1) => `${JSON.stringify({ k: 'epoch', sessionId, epoch, startSeq: 1, through: 0, at: 0 })}\n`;
  const ev = (sessionId: string, seq: number) => `${JSON.stringify({ id: `ev_${seq}`, seq, createdAt: '', sessionId, turnId: null, type: 'x', actor: null, data: {} })}\n`;

  it('a symlinked journal is refused: not opened for writing, and read as no journal', async () => {
    const target = path.join(dir, 'elsewhere.jsonl');
    fs.writeFileSync(target, epochLine(sid) + ev(sid, 1));
    fs.symlinkSync(target, file);
    await expect(Journal.open(file, { sessionId: sid, epoch: 1, lastSeq: 0 })).rejects.toMatchObject({ code: 'ELOOP' });
    expect(readJournalFile(file, 0)).toEqual({ epoch: 0, startSeq: 0, through: 0, lastSeq: 0, events: [] });
    expect(fs.readFileSync(target, 'utf8')).toBe(epochLine(sid) + ev(sid, 1)); // untouched
    // A dangling link is not created through either.
    fs.rmSync(file);
    fs.symlinkSync(path.join(dir, 'made.jsonl'), file);
    await expect(Journal.open(file, { sessionId: sid, epoch: 1, lastSeq: 0 })).rejects.toMatchObject({ code: 'ELOOP' });
    expect(fs.existsSync(path.join(dir, 'made.jsonl'))).toBe(false);
  });

  it('a line naming another session is skipped by the unlocked reader and by an open', async () => {
    const other = mintId('cs');
    fs.writeFileSync(file, epochLine(sid) + ev(sid, 1) + epochLine(other, 9) + ev(other, 2) + ev(other, 3) + ev(sid, 2));
    const r = readJournalFile(file, 0);
    expect(r).toMatchObject({ epoch: 1, lastSeq: 2 });
    expect(r.events.map((e) => [e.sessionId, e.seq])).toEqual([[sid, 1], [sid, 2]]);
    const j = await take();
    expect(j.epoch).toBe(1);
    expect(j.lastSeq).toBe(2);
    expect(j.read(0, 10).map((e) => [e.sessionId, e.seq])).toEqual([[sid, 1], [sid, 2]]);
    expect(status(j, null, 'next').seq).toBe(3);
  });
});

describe('Journal', () => {

  it('is exclusive: a second open is refused while the first holds it, and allowed after release', async () => {
    const a = await take();
    await expect(Journal.open(file, { sessionId: sid, epoch: 1, lastSeq: 0 })).rejects.toMatchObject({ code: 'locked' });
    await a.release();
    open.splice(0);
    const b = await take();
    expect(b.lastSeq).toBe(0);
  });

  it('refuses a lower epoch', async () => {
    await (await take({ epoch: 3 })).release();
    open.splice(0);
    await expect(take({ epoch: 2 })).rejects.toMatchObject({ code: 'stale_epoch' });
  });

  it('a higher epoch with the DO ahead continues from the DO\'s lastSeq', async () => {
    const a = await take();
    status(a, null, 'idle');
    await a.release();
    open.splice(0);
    const b = await take({ epoch: 2, lastSeq: 9 });
    expect(b.lastSeq).toBe(9);
    expect(status(b, 'idle', 'running').seq).toBe(10);
  });

  it('pages reads through the sparse index', async () => {
    const j = await take();
    for (let i = 0; i < 300; i++) status(j, 'idle', 'running');
    expect(j.read(0, 1000)).toHaveLength(300);
    expect(j.read(130, 5).map((e) => e.seq)).toEqual([131, 132, 133, 134, 135]);
    expect(j.read(299, 10).map((e) => e.seq)).toEqual([300]);
    expect(j.read(300)).toEqual([]);
  });

  it('redacts every string in data', async () => {
    const j = await take({ redact: (s) => s.replaceAll('sekrit', '[redacted]') });
    const e = j.append('message.received', { input: 'my sekrit', ifBusy: 'queue', delivery: 'queued', interruptedTurnIds: [], declinedAskIds: [], attachments: [], surfaceId: null }, { turnId: mintId('tn'), actor: ann });
    expect((e.data as { input: string }).input).toBe('my [redacted]');
    expect(fs.readFileSync(file, 'utf8')).not.toContain('sekrit');
  });

  it('drops a torn last line on open', async () => {
    const a = await take();
    status(a, null, 'idle');
    await a.release();
    open.splice(0);
    fs.appendFileSync(file, '{"seq":2,"type":"x"');
    const b = await take();
    expect(b.lastSeq).toBe(1);
    expect(status(b, 'idle', 'running').seq).toBe(2);
    expect(readJournalFile(file, 0).events.map((e) => e.seq)).toEqual([1, 2]);
  });

  it('an adoption that dies mid-tail leaves the file at its old epoch; the rerun adopts it identically (review r2 P1-2)', async () => {
    const a = await take();
    for (let i = 0; i < 6; i++) status(a, null, `s${i}`);
    await a.release();
    open.splice(0);
    const ev = (seq: number, data: unknown) => ({ id: `ev_do${seq}`, seq, createdAt: '', sessionId: sid, turnId: null, type: 'runtime.suspended', actor: null, data });
    // The write of seq 5 throws (a crash, a full disk) after seq 4 is on file.
    const torn = [ev(4, { reason: 'lost' }), ev(5, { bad: 1n }), ev(6, {})] as never[];
    await expect(Journal.open(file, { sessionId: sid, epoch: 2, lastSeq: 6, epochStartSeq: 4, tail: torn })).rejects.toThrow();
    const r = readJournalFile(file, 0);
    expect(r).toMatchObject({ epoch: 1, startSeq: 1, lastSeq: 4 });
    expect(r.events.map((e) => e.id)).toEqual([expect.stringMatching(/^ev_/), expect.anything(), expect.anything(), 'ev_do4']);
    // The gateway's next `epoch` (hello says 1): cut at 4 again, the whole tail, then the commit record.
    const tail = [ev(4, { reason: 'lost' }), ev(5, {}), ev(6, {})];
    const b = await take({ epoch: 2, lastSeq: 6, epochStartSeq: 4, tail });
    expect(b.lastSeq).toBe(6);
    const r2 = readJournalFile(file, 0);
    expect(r2).toMatchObject({ epoch: 2, startSeq: 4, through: 6, lastSeq: 6 });
    expect(r2.events.slice(3)).toEqual(tail);
    // The epoch line is the last line: the commit record.
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
    expect(JSON.parse(lines.at(-1)!)).toMatchObject({ k: 'epoch', epoch: 2, startSeq: 4, through: 6 });
  });

  it('readJournalFile reads only what was appended since, and rescans a file cut and rewritten', async () => {
    const a = await take();
    for (let i = 0; i < 300; i++) status(a, null, `s${i}`);
    expect(readJournalFile(file, 0, 1000).events).toHaveLength(300);
    expect(readJournalFile(file, 250, 10).events.map((e) => e.seq)).toEqual([251, 252, 253, 254, 255, 256, 257, 258, 259, 260]);
    status(a, null, 'more');
    expect(readJournalFile(file, 299).events.map((e) => e.seq)).toEqual([300, 301]);
    await a.release();
    open.splice(0);
    // A new epoch cuts at 200 and writes past the old end: the cached state must not survive it.
    const tail = Array.from({ length: 150 }, (_, i) => ({
      id: `ev_new${i}`,
      seq: 200 + i,
      createdAt: '',
      sessionId: sid,
      turnId: null,
      type: 'x',
      actor: null,
      data: { pad: 'y'.repeat(40) },
    }));
    await take({ epoch: 2, lastSeq: 349, epochStartSeq: 200, tail });
    const r = readJournalFile(file, 198, 3);
    expect(r.epoch).toBe(2);
    expect(r.lastSeq).toBe(349);
    expect(r.events.map((e) => e.id)).toEqual([expect.stringMatching(/^ev_/), 'ev_new0', 'ev_new1']);
  });
});

describe('a retry marker commits only with its event', () => {
  it('a torn prefix never publishes an event or suppresses a retry, even after its seq is reused', async () => {
    const j = await take();
    status(j, null, 'old');
    j.idemPut({ id: 'legacy', op: 'old', hash: 'old', result: {}, seq: 1 });
    const start = j.size;
    const once = (e: { seq: number }) => ({ id: 'key', op: 'host.record', hash: 'hash', result: { seq: e.seq }, seq: e.seq });
    const event = j.append('delivery.failed', { code: 'lost 👋' }, { once });
    await j.release();
    const data = fs.readFileSync(file);
    const boundary = data.indexOf(10, start) + 1;
    for (const end of [start, boundary - 1, boundary, boundary + 1, data.length - 2, data.length - 1, data.length]) {
      fs.writeFileSync(file, data.subarray(0, end));
      const complete = end === data.length;
      expect(readJournalFile(file, 1).events).toEqual(complete ? [event] : []);
      const r = await take();
      expect(r.idemGet('legacy')?.seq).toBe(1);
      expect(r.read(1, 10)).toEqual(complete ? [event] : []);
      expect(r.idemGet('key')?.seq).toBe(complete ? 2 : undefined);
      if (!complete) expect(status(r, 'old', 'new').seq).toBe(2);
      await r.release();
      const reopened = await take();
      expect(reopened.idemGet('key')?.seq).toBe(complete ? 2 : undefined);
      if (!complete) reopened.append('delivery.failed', {}, { once });
      expect(reopened.read(0, 10).filter((e) => e.type === 'delivery.failed')).toHaveLength(1);
      await reopened.release();
    }
  });

  it('a checkpoint keeps a pair, but an epoch replacing the event also drops its retry record', async () => {
    const j = await take();
    status(j, null, 'old');
    j.append('delivery.failed', {}, { once: (e) => ({ id: 'key', op: 'host.record', hash: 'hash', result: { seq: e.seq }, seq: e.seq }) });
    j.checkpoint({});
    await j.release();
    const same = await take();
    expect(same.idemGet('key')?.seq).toBe(2);
    await same.release();
    const next = await take({ epoch: 2, epochStartSeq: 2, lastSeq: 1 });
    expect(next.idemGet('key')).toBeUndefined();
    expect(status(next, 'old', 'new').seq).toBe(2);
    await next.release();
    const r = await take({ epoch: 2 });
    expect(r.idemGet('key')).toBeUndefined();
    expect(r.read(1, 10).map((e) => e.type)).toEqual(['session.status_changed']);
  });
});
