// Claude Code's compaction hooks (work 068 §1): what it is told to keep, and
// the summary's length on the way out, which the harness reports as a
// `compaction` record (compaction.ts reads it); and the workspace
// instructions a subagent gets (workspace-prompt.ts).

import type { HookCallbackMatcher, HookEvent } from '@anthropic-ai/claude-agent-sdk';
import { subagentWorkspaceHook } from './workspace-prompt.js';
import type { Part } from '../../../protocol.js';

/**
 * Calvin's keep-list, sent as the compaction's custom instructions through a
 * `PreCompact` hook's `systemMessage` (Claude Code appends what PreCompact
 * hooks print to the instructions; verified with a marker word).
 */
export const KEEP_LIST = [
  'This conversation is a Slack thread where people direct the work; the summary is all later turns will have. Keep, in their own words where short:',
  '- the task as the person asked it, and any change to it since;',
  '- every decision made and its reason;',
  '- the file paths created, edited or relied on;',
  '- branch names, commits, and pull request and issue links;',
  '- open questions, and what is waiting on whom;',
  '- preferences and constraints the person stated (style, scope, what not to do).',
  'Drop tool output that can be read again.',
].join('\n');

/**
 * The keep-list of a session with a part (design 025 section 8.11): its opening line names no
 * surface, the items above stay, and five are added. One list for every part.
 */
export const PART_KEEP_LIST = [
  'A person directs this work through a platform; the summary is all later turns will have. Keep, in their own words where short:',
  ...KEEP_LIST.split('\n').slice(1, -1),
  "- what this session is (an area's, a work's, or a helper) and every id in its note (ar_…, wk_…, cs_…);",
  '- the standing as last reported, word for word: aim, where it stands, next, when the person hears next, what is awaited;',
  '- every open ask by id with its line, and every decision recorded with decided;',
  '- the sessions you started, by id, and what each was for;',
  "- for an area: where each of the person's recent lines went.",
  'Drop tool output that can be read again.',
].join('\n');

/**
 * The harness's hooks: the compaction's keep-list in, the summary's length out; a subagent's workspace instructions
 * (workspace-prompt.ts). `part` is read at each compaction, so a spare's hooks serve the session that claims it.
 */
export function compactionHooks(onSummary: (chars: number) => void, part?: () => Part | null | undefined): Partial<Record<HookEvent, HookCallbackMatcher[]>> {
  return {
    SubagentStart: [subagentWorkspaceHook()],
    PreCompact: [{ hooks: [async () => ({ systemMessage: part?.() ? PART_KEEP_LIST : KEEP_LIST })] }],
    PostCompact: [
      {
        hooks: [
          async (input) => {
            if (input.hook_event_name === 'PostCompact') onSummary(input.compact_summary?.length ?? 0);
            return {};
          },
        ],
      },
    ],
  };
}
