import { Schema } from 'effect';
import { describe, expect, it } from 'vitest';
import vectors from '../../schema/fold-vectors.json' with { type: 'json' };
import type { JournalEvent } from '../protocol.js';
import { mintId } from '../session-ids.js';
import { Fold } from './fold.js';
import { EVENT_DATA, type EventDataOf, type EventType } from './schema-events.js';

const sid = mintId('cs');
const ann = { id: 'usr_ann', name: 'Ann', via: 'api', client: null };

function feed() {
  const fold = new Fold({ sessionId: sid, owner: { id: 'usr_ann', name: 'Ann', email: null }, dashboardUrl: 'https://x/d' });
  let seq = 0;
  const add = <T extends EventType>(type: T, data: EventDataOf<T>, turnId: string | null = null) => {
    Schema.decodeUnknownSync(EVENT_DATA[type] as unknown as Schema.Codec<unknown, unknown>)(data);
    const e: JournalEvent = { id: mintId('ev'), seq: ++seq, createdAt: new Date(1_700_000_000_000 + seq * 1000).toISOString(), sessionId: sid, turnId, type, actor: ann, data };
    fold.apply(e);
    fold.setLog({ lastSeq: seq });
    return e;
  };
  return { fold, add };
}

const ask = (id: string, turnId: string, status = 'open') => ({
  id, sessionId: sid, turnId, kind: 'question', status, createdAt: new Date(0).toISOString(), closedAt: null, closedBy: null, answer: null,
  approval: null, question: { questions: [] }, secret: null,
});

describe('Fold', () => {

  it('a snapshot restored and fed the rest equals the fold of the whole log (journal checkpoint)', () => {
    const { fold, add } = feed();
    const events: JournalEvent[] = [];
    const t1 = mintId('tn');
    const m1 = mintId('tn');
    const sa = mintId('sa');
    const sub = {
      id: sa, sessionId: sid, turnId: t1, callId: 'c9', name: 'n', agentType: 'Explore', background: true, status: 'running', activity: null,
      toolCalls: 0, tokens: 0, createdAt: new Date(0).toISOString(), endedAt: null, durationMs: null, result: null, resultTruncated: false, error: null, stoppedBy: null,
    };
    events.push(
      add('session.created', { title: 'hello', origin: { type: 'opc', client: 'opc/1', slack: null }, settings: { model: 'm1', effort: null, mode: 'default', speed: null } }),
      add('session.updated', { changes: { 'metadata.k': { from: null, to: 'v' } } }),
      add('message.received', { input: 'go', ifBusy: 'queue', delivery: 'started', interruptedTurnIds: [], declinedAskIds: [], attachments: [], surfaceId: null }, t1),
      add('turn.started', { model: null, effort: null, mode: null, trigger: 'message', subagentId: null }, t1),
      add('message.received', { input: 'use pnpm', ifBusy: 'steer', delivery: 'steered', interruptedTurnIds: [], declinedAskIds: [], attachments: [], surfaceId: null, messageId: m1 }, t1),
      add('tool.started', { subagentId: null, toolName: 'Bash', callId: 'c1', parentCallId: null, title: 'ls', input: {}, inputTruncated: false }, t1),
      add('subagent.started', { subagent: sub }, t1),
      add('ask.opened', { ask: ask(mintId('ak'), t1) as never }, t1),
      add('usage.recorded', { model: null, inputTokens: 5, outputTokens: 1, reasoningTokens: 0, cachedTokens: 0, cacheWriteTokens: 0, costUsd: '0.01', firstTokenMs: null, durationMs: null, usedTokens: 10, windowTokens: 100 }, t1),
    );
    const restored = Fold.restore(fold.seed, JSON.parse(JSON.stringify(fold.snapshot())))!;
    expect(restored).toBeDefined();
    const rest = [
      add('tool.completed', { subagentId: null, toolName: 'Bash', callId: 'c1', parentCallId: null, title: 'ls', output: '', outputTruncated: false, fileChanges: null, durationMs: null }, t1),
      add('turn.completed', { text: 'done', durationMs: 1, silent: false }, t1),
    ];
    for (const e of rest) restored.apply(e);
    restored.setLog({ lastSeq: events.length + rest.length });
    const view = (f: Fold) => ({ s: { ...f.session(), lastActiveAt: null }, t: f.turns(), a: f.asks(), sa: f.subagents(), c: f.openCalls(t1), q: f.seqOf(sa), m: f.steered(m1) });
    expect(view(restored)).toEqual(view(fold));
    expect(view(restored).m).toBe(t1);
    expect(fold.steered(t1)).toBeUndefined();
    expect(view(fold).s).toMatchObject({ title: 'hello', metadata: { k: 'v' }, context: { usedTokens: 10 }, lastText: 'done' });
    expect(Fold.restore(fold.seed, { ...fold.snapshot(), v: 0 })).toBeUndefined();
    expect(Fold.restore(fold.seed, null)).toBeUndefined();
  });
});

// The backend folds the same log on its own (services/managed-agents/src/actors/session-log/fold.ts, the same cases in its
// test/session-fold.test.ts): two folds that part ways show a session differently on its host and on the web.
describe('the shared fold vectors', () => {
  it.each(vectors.cases)('$name', (c) => {
    const fold = new Fold({ sessionId: vectors.sessionId, owner: { id: 'usr_ann', name: 'Ann', email: null } });
    for (const e of c.events) fold.apply(e as JournalEvent);
    expect({ turns: fold.turns(), asks: fold.asks(), subagents: fold.subagents() }).toEqual({ turns: c.turns, asks: c.asks, subagents: c.subagents });
    expect(fold.session()).toMatchObject(c.session);
  });
});
