import type { HookInput } from '@anthropic-ai/claude-agent-sdk';
import { describe, expect, it } from 'vitest';
import type { Part } from '../../../protocol.js';
import { blocked, blockedTools, partToolHooks } from './part-tools-blocked.js';

const AREA_ONLY = ['Bash', 'Edit', 'MultiEdit', 'Write', 'NotebookEdit', 'Agent'];

describe('the harness tools a part does not get', () => {
  it('a session with no part is blocked from nothing', () => {
    expect(blockedTools(null)).toEqual([]);
    expect(blockedTools(undefined)).toEqual([]);
    for (const name of ['AskUserQuestion', ...AREA_ONLY]) expect(blocked(null, name)).toBeUndefined();
  });

  it('every part loses AskUserQuestion; only an area loses the shell, editing and sub-agents', () => {
    expect(blockedTools('work')).toEqual(['AskUserQuestion']);
    expect(blockedTools('helper')).toEqual(['AskUserQuestion']);
    expect(blockedTools('area')).toEqual(expect.arrayContaining(['AskUserQuestion', ...AREA_ONLY]));
    for (const name of AREA_ONLY) {
      expect(blocked('work', name)).toBeUndefined();
      expect(blocked('helper', name)).toBeUndefined();
    }
    for (const name of ['Read', 'Grep', 'WebFetch', 'mcp__calvin__start_work']) expect(blocked('area', name)).toBeUndefined();
  });

  it('the denial names the tool to use instead', () => {
    expect(blocked('work', 'AskUserQuestion')).toContain('ask tool');
    expect(blocked('helper', 'AskUserQuestion')).toContain('BLOCKED:');
    expect(blocked('area', 'Bash')).toContain('start_work');
    expect(blocked('area', 'Agent')).toContain('start_session');
  });
});

describe('the PreToolUse hook', () => {
  const call = (part: Part | null, tool_name: string) => {
    const h = partToolHooks(() => part).PreToolUse![0];
    return h.hooks[0]({ hook_event_name: 'PreToolUse', tool_name, tool_input: {} } as HookInput, undefined, { signal: new AbortController().signal });
  };

  it('matches exactly the names any part is blocked from', () => {
    expect(partToolHooks(() => null).PreToolUse![0].matcher!.split('|').sort()).toEqual([...blockedTools('area')].sort());
  });

  it('allows everything for a session with no part', async () => {
    expect(await call(null, 'Bash')).toEqual({});
    expect(await call(null, 'AskUserQuestion')).toEqual({});
  });

  it('denies with the reason for the part bound when the tool is called, not when the hook was made', async () => {
    let part: Part | null = null;
    const h = partToolHooks(() => part).PreToolUse![0].hooks[0];
    const bash = () => h({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: {} } as HookInput, undefined, { signal: new AbortController().signal });
    expect(await bash()).toEqual({});
    part = 'area';
    expect(await bash()).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: blocked('area', 'Bash') } });
    part = 'work';
    expect(await bash()).toEqual({});
  });
});
