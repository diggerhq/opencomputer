// A code channel's context bar: the session's folder, branch, model, mode,
// cost and context, as Slack shows them above the channel. The runner sets it
// with its client (thread.ts); the thread fold names the same items.

import type { SlackCall } from './slack-call.js';
import { fmtTokens } from './tool-titles.js';

export interface ContextBarItem {
  key: string;
  label: string;
  icon: string;
}

/** `branch`: the folder's git branch, when it has one. `cwd` unset: the folder is not known, and is not shown. */
export function contextBar(s: { cwd?: string; branch?: string; model?: string; mode: string; costUsd: number; ctxTokens: number }): ContextBarItem[] {
  return [
    ...(s.cwd === undefined ? [] : [{ key: 'cwd', label: s.cwd.split('/').filter(Boolean).pop() ?? '', icon: 'folder' }]),
    ...(s.branch ? [{ key: 'branch', label: s.branch, icon: 'branch' }] : []),
    { key: 'model', label: (s.model ?? 'default').replace(/^claude-/, ''), icon: 'code' },
    // Bypass is the default and not something users need to see; other modes change behavior, so they show.
    ...(s.mode !== 'bypassPermissions' ? [{ key: 'mode', label: s.mode, icon: 'terminal' }] : []),
    { key: 'cost', label: `$${s.costUsd.toFixed(2)} · ctx ${fmtTokens(s.ctxTokens)}`, icon: 'hierarchy' },
  ];
}

export function barCall(channel: string, items: ContextBarItem[]): SlackCall<'agents.conversations.setProperties'> {
  return { method: 'agents.conversations.setProperties', args: { channel_id: channel, code_channel: { context_bar_items: items } } };
}
