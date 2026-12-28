import type { PermissionUpdate } from '@anthropic-ai/claude-agent-sdk';
import { describe, expect, it } from 'vitest';
import type { GateAsk, GateDecision } from '../types.js';
import { claudeGate } from './gate.js';

const suggestions: PermissionUpdate[] = [{ type: 'addRules', rules: [{ toolName: 'Bash' }], behavior: 'allow', destination: 'session' }];
const opts = (o: object = {}) => ({ signal: new AbortController().signal, toolUseID: 'tu1', requestId: 'r1', suggestions, ...o });
const through = async (d: GateDecision, o: object = {}) => {
  let seen: GateAsk | undefined;
  const r = await claudeGate(async (_n, _i, ask) => ((seen = ask), d))('Bash', { command: 'ls' }, opts(o) as never);
  return { r, seen: seen! };
};

describe('claudeGate', () => {
  it("an allow; remembered, it hands back Claude Code's suggestions; with a mode, it sets the session's", async () => {
    expect((await through({ behavior: 'allow', updatedInput: { command: 'ls' } })).r).toEqual({ behavior: 'allow', updatedInput: { command: 'ls' } });
    expect((await through({ behavior: 'allow', updatedInput: {}, remember: true })).r).toEqual({ behavior: 'allow', updatedInput: {}, updatedPermissions: suggestions });
    expect((await through({ behavior: 'allow', updatedInput: {}, mode: 'acceptEdits' })).r).toEqual({
      behavior: 'allow',
      updatedInput: {},
      updatedPermissions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }],
    });
  });
});
