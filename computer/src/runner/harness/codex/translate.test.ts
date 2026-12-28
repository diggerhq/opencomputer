import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { HarnessEvent } from '../types.js';
import { errorRecords, Translator, usageOf } from './translate.js';

/** What Codex sent in a recorded transcript (testdata/), translated. */
function replay(name: string) {
  const rec = readFileSync(path.join(import.meta.dirname, 'testdata', `${name}.jsonl`), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  const t = new Translator();
  t.follow(rec.find((r) => r.m?.result?.thread).m.result.thread.id);
  return rec.filter((r) => r.dir === 'in' && r.m.method).flatMap((r) => t.translate(r.m.method, r.m.params));
}
const bodies = (es: HarnessEvent[]) => es.filter((e) => e.t !== 'live');

const T = 'th';
const U = 'tu';
const p = (x: object) => ({ threadId: T, turnId: U, ...x });

describe('Translator', () => {
  it('a usage limit, a refused model, an interrupt', () => {
    const limit = bodies(replay('limit'));
    expect(limit.filter((e) => e.t === 'limit' || e.t === 'error')).toEqual([{ t: 'limit', kind: 'rate' }]);
    expect(limit.at(-1)).toMatchObject({ t: 'turn_ended', reason: 'error', detail: 'usageLimitExceeded' });
    const bad = bodies(replay('badmodel'));
    expect(bad.filter((e) => e.t === 'error')).toEqual([expect.objectContaining({ kind: 'model', code: 'model_not_found' })]);
    expect(bodies(replay('interrupt')).at(-1)).toMatchObject({ t: 'turn_ended', reason: 'interrupted' });
  });

  it("drops other threads (subagents) and anything outside the session's turn", () => {
    const t = new Translator();
    t.follow(T);
    expect(t.translate('item/started', p({ item: { id: 'x', type: 'agentMessage' } }))).toEqual([]);
    expect(t.translate('turn/started', { threadId: 'other', turn: { id: U } })).toEqual([]);
    expect(t.translate('turn/started', { threadId: T, turn: { id: U } })).toEqual([{ t: 'request', phase: 'start' }]);
    expect(t.translate('item/started', { threadId: T, turnId: 'old', item: { id: 'x', type: 'agentMessage' } })).toEqual([]);
  });

  it('usage counts cached input apart; errors map to limits and kinds', () => {
    expect(usageOf({ inputTokens: 10, cachedInputTokens: 4, outputTokens: 2 })).toEqual({ input: 6, output: 2, cacheRead: 4, cacheWrite: 0 });
    expect(errorRecords('contextWindowExceeded', 'full')[0]).toEqual({ t: 'limit', kind: 'context' });
    expect(errorRecords('usageLimitExceeded', 'x', 5)[0]).toEqual({ t: 'limit', kind: 'rate', resetAt: 5 });
    expect(errorRecords('unauthorized', 'no')[0]).toMatchObject({ t: 'error', kind: 'auth' });
    expect(errorRecords('other', 'odd')[0]).toEqual({ t: 'error', kind: 'model', code: 'other', message: 'odd' });
  });
});
