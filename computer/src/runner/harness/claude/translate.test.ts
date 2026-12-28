import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { describe, expect, it } from 'vitest';
import { isOutOfCredits, Translator } from './translate.js';

const assistant = (text: string, extra: Record<string, unknown> = {}) =>
  ({ type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'text', text }] }, ...extra }) as unknown as SDKMessage;

const tr = (...ms: object[]) => {
  const t = new Translator();
  return ms.flatMap((m) => t.translate(m as SDKMessage));
};

describe('Translator', () => {
  it('an unstreamed answer falls back to its text; a tool call is a record with its input', () => {
    const m = { type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'text', text: 'Let me look.' }, { type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'ls' } }] } };
    expect(tr(m)).toEqual([{ t: 'message' }, { t: 'text', delta: 'Let me look.' }, { t: 'tool', id: 'tu1', name: 'Bash', input: { command: 'ls' } }]);
  });

  it('results end the turn with their subtype as detail, usage, API time and the running cost', () => {
    expect(tr({ type: 'result', subtype: 'success', usage: { input_tokens: 5, output_tokens: 7 }, duration_api_ms: 900, total_cost_usd: 0.2 })).toEqual([
      { t: 'turn_ended', reason: 'done', usage: { input: 5, output: 7, cacheRead: 0, cacheWrite: 0 }, apiMs: 900, costTotalUsd: 0.2 },
    ]);
    // A stop or a failure: Session and TurnEvents tell which by whether they stopped it.
    expect(tr({ type: 'result', subtype: 'error_during_execution' })[0]).toMatchObject({ reason: 'error', detail: 'error_during_execution' });
    expect(tr({ type: 'result', subtype: 'error_max_turns' })[0]).toMatchObject({ reason: 'error', detail: 'error_max_turns' });
  });

  it('the result of a command left unfinished ends no turn; a turn about one that finished does', () => {
    const about = (num_turns: number) => ({ type: 'result', subtype: 'success', result: '', num_turns, origin: { kind: 'task-notification' } });
    expect(tr(about(0))).toEqual([]);
    expect(tr(about(1))).toMatchObject([{ t: 'turn_ended', reason: 'done' }]);
    // A command of the harness's own (`/compact`) asks no model either, and answers the person's message.
    expect(tr({ ...about(0), origin: undefined })).toMatchObject([{ t: 'turn_ended', reason: 'done' }]);
    // Mid-turn it cannot be told from the turn's own: a turn left open would be worse than one that ends early.
    const t = new Translator();
    t.translate({ type: 'assistant', message: { content: [] } } as unknown as SDKMessage);
    expect(t.translate(about(0) as unknown as SDKMessage)).toMatchObject([{ t: 'turn_ended' }]);
    expect(t.translate(about(0) as unknown as SDKMessage)).toEqual([]);
  });

  it('a turn that ended on an API error fails: `is_error`, or the main thread ending on an `error`, with the error as detail', () => {
    const t = new Translator();
    const end = (m: Record<string, unknown> = {}) => t.translate({ type: 'result', subtype: 'success', ...m } as unknown as SDKMessage)[0];
    // The model proxy's 503 for a session it holds no credential for, as Claude Code ends the turn after its retries.
    t.translate(assistant('API Error: 503 model credential for this session is not ready', { error: 'server_error' }));
    expect(end({ is_error: true })).toMatchObject({ t: 'turn_ended', reason: 'error', detail: 'server_error' });
    expect(end({ is_error: true })).toMatchObject({ reason: 'error', detail: 'api_error' });
    t.translate(assistant('API Error: 500', { error: 'unknown' }));
    expect(end()).toMatchObject({ reason: 'error', detail: 'unknown' });
    // A recovered request and a subagent's error do not fail the main turn; a credit refusal does.
    t.translate(assistant('', { error: 'max_output_tokens' }));
    t.translate(assistant('continued'));
    expect(end()).toEqual(expect.objectContaining({ reason: 'done' }));
    t.translate(assistant('API Error: 500', { error: 'server_error', parent_tool_use_id: 'task1' }));
    expect(end()).not.toHaveProperty('detail');
    t.translate(assistant('API Error: 402 requires more credits', { error: 'billing_error' }));
    expect(end({ is_error: true })).toMatchObject({ reason: 'error', detail: 'insufficient_credits' });
    t.translate(assistant('model not allowed', { error: 'model_not_found' }));
    expect(end({ is_error: true })).toMatchObject({ reason: 'done' });
  });
});

// Credit detection controls billing notices and must distinguish a capped key from invalid credentials.
it.each([
  ['API Error: 402 requires more credits', true],
  ['API Error: 403 {"error":{"message":"Key limit exceeded (total limit)."}}', true],
  ['API Error: 403 invalid API key', false],
])('classifies %s as a credit refusal: %s', (text, expected) => {
  expect(isOutOfCredits(assistant(text, { error: 'authentication_failed' }))).toBe(expected);
  expect(isOutOfCredits(assistant(text, { parent_tool_use_id: 'task1' }))).toBe(false);
});
