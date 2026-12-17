// The harness's own tools a session's part does not get (design 025 section
// 8.10, "Harness tools"): AskUserQuestion for every part, because `ask`
// replaces it; shell, edit, write and sub-agent tools for an area's session,
// which routes and answers.
//
// A spare's claim cannot set `disallowedTools` (fixed at prewarm, SDK 0.3.295),
// so the list reaches Claude Code three ways, each closing what the one before
// leaves open:
// - a cold start names it in `disallowedTools`, a claim in its `settings`
//   overlay as `permissions.deny` (process.ts);
// - a PreToolUse hook, installed at prewarm and reading the part late, denies
//   the same names: it is asked in bypass mode too, where canUseTool is not;
// - the session's gate (session.ts) denies them, for a harness with no hooks.
//
// Invariant: a session with no part is blocked from nothing here.

import type { HookCallbackMatcher, HookEvent } from '@anthropic-ai/claude-agent-sdk';
import type { Part } from '../../../protocol.js';

const EVERY_PART = ['AskUserQuestion'] as const;
/** `Task` is the sub-agent tool's name before Claude Code called it `Agent`. */
const AREA = ['Bash', 'Edit', 'MultiEdit', 'Write', 'NotebookEdit', 'Agent', 'Task'] as const;

/** The harness tools a session of `part` may not call; none without a part. */
export function blockedTools(part: Part | null | undefined): string[] {
  if (!part) return [];
  return part === 'area' ? [...EVERY_PART, ...AREA] : [...EVERY_PART];
}

/** What the model reads when it calls one: the tool to use instead. */
export function blockedReason(part: Part, name: string): string {
  if (name === 'AskUserQuestion') {
    return part === 'helper'
      ? 'AskUserQuestion is not available. A helper does not ask the person. Start your last line with BLOCKED: and say what you need, or tell your parent with blocking: true.'
      : 'AskUserQuestion is not available. Ask the person with the ask tool (mcp__calvin__ask): it carries what the question blocks and your recommendation, and does not hold your turn.';
  }
  if (name === 'Agent' || name === 'Task') return `${name} is not available to an area's session. Labour for an area goes to work (start_work) or to a helper (start_session), where the person can see and stop it.`;
  return `${name} is not available to an area's session: it routes and answers. Start work for this (start_work), or a helper when it is only digging (start_session).`;
}

/** The denial for `name` by a session of `part`, or undefined when it may run. */
export function blocked(part: Part | null | undefined, name: string): string | undefined {
  return part && blockedTools(part).includes(name) ? blockedReason(part, name) : undefined;
}

/** The PreToolUse hook: `part` is read at each call, so a spare's hook serves the session that claims it. */
export function partToolHooks(part: () => Part | null | undefined): Partial<Record<HookEvent, HookCallbackMatcher[]>> {
  return {
    PreToolUse: [
      {
        matcher: [...EVERY_PART, ...AREA].join('|'),
        hooks: [
          async (input) => {
            if (input.hook_event_name !== 'PreToolUse') return {};
            const why = blocked(part(), input.tool_name);
            return why ? { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: why } } : {};
          },
        ],
      },
    ],
  };
}
