// Claude Code-style one-line titles for tool calls, what a card says of a
// call's input and output, and the turn's footer. Pure, and with no package
// import (not even node:path), so the runner and the platform's fold
// (thread-fold.ts) say the same of the same call.

import { fmtDuration } from './step-cards.js';

/** The tools that keep the summary, as a harness names them: no step of the work, and not shown as one. */
export const PAGE_TOOLS = ['mcp__calvin__page_edit', 'mcp__calvin__page_read'] as const;
/** Calls that are no step of the work: what a turn says of it as it ends. They put no summary behind, and the words before them are still the reply. */
export const NOT_WORK = new Set<string>([
  ...PAGE_TOOLS,
  'ToolSearch',
  ...['add_result', 'mark_ready', 'need_you', 'propose_done', 'review_summary', 'withdraw_need'].map((t) => `mcp__calvin__${t}`),
]);
/** Internal plumbing the user doesn't need to watch. */
export const HIDDEN_TOOLS = new Set<string>(['ToolSearch', ...PAGE_TOOLS]);
export const SEND_FILE_TOOL = 'mcp__calvin__send_file';
export const POST_CARD_TOOL = 'mcp__calvin__post_card';

/** A POSIX path's segments, with `.`, `..` and empty ones resolved. */
const parts = (p: string) => {
  const out: string[] = [];
  for (const s of p.split('/')) {
    if (s === '..') out.pop();
    else if (s && s !== '.') out.push(s);
  }
  return out;
};
/** `to` as seen from `from`, both absolute POSIX paths (node's path.relative for those). */
export function relative(from: string, to: string): string {
  const a = parts(from);
  const b = parts(to);
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return [...a.slice(i).map(() => '..'), ...b.slice(i)].join('/');
}
const basename = (p: string) => parts(p).at(-1) ?? '';

const one = (s: unknown, n = 120) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
};


/** A command without the working directory in its paths. */
const under = (command: unknown, cwd: string | undefined) => (cwd === undefined ? String(command ?? '') : String(command ?? '').replaceAll(cwd + '/', ''));

/** `cwd` undefined: where the session works is not known, and every path and command is shown whole. */
export function toolTitle(name: string, input: any, cwd: string | undefined): string {
  const rel = (p: unknown) => {
    const s = String(p ?? '');
    return cwd !== undefined && s.startsWith(cwd) ? relative(cwd, s) || '.' : s;
  };
  switch (name) {
    case 'Bash':
      // Claude describes each command ("Run the tests"); that reads better than the command itself.
      if (input.description) return one(input.description, 100);
      return `Bash(${shortCommand(under(input.command, cwd))})`;
    case 'Read':
      return `Read(${rel(input.file_path)})`;
    case 'Write':
      return `Write(${rel(input.file_path)})`;
    case 'Edit':
    case 'MultiEdit':
      return `Update(${rel(input.file_path)})`;
    case 'NotebookEdit':
      return `Update(${rel(input.notebook_path)})`;
    case 'Glob':
      return `Glob(${one(input.pattern)})`;
    case 'Grep':
      return `Grep("${one(input.pattern, 60)}"${input.path ? ` in ${rel(input.path)}` : ''})`;
    case 'WebFetch':
      return `Fetch(${one(input.url)})`;
    case 'WebSearch':
      return `Search("${one(input.query)}")`;
    case 'Task':
    case 'Agent':
      return `Agent(${one(input.description ?? input.subagent_type)})`;
    case 'TodoWrite':
      return 'Update todos';
    case 'ExitPlanMode':
      return 'Plan ready';
    case 'AskUserQuestion':
      return 'Question';
    case 'mcp__calvin__send_file':
      return `Send ${basename(String(input.path ?? ''))}`;
    case 'mcp__calvin__start_thread':
      return `New thread: ${one(input.task ?? '', 100)}`;
    case 'mcp__calvin__read_thread':
      return `Read thread ${one(input.thread ?? '', 100)}`;
    case 'mcp__calvin__links':
      return input.thread ? `Links of ${one(input.thread, 100)}` : 'Links of this thread';
    case 'mcp__calvin__post_thread':
      return `Post to thread ${one(input.thread ?? '', 100)}`;
    case 'mcp__calvin__request_secret':
      return `Ask for $${one(input.name, 60)}`;
    default:
      // `calvin` is the internal MCP server name; Slack users know the bot as Computer.
      return `${name.replace(/^mcp__(calvin__)?/, '')}(${one(JSON.stringify(input), 80)})`;
  }
}

/** First line of a command, short: a heredoc script or long pipeline is noise in a title. */
export function shortCommand(cmd: string, n = 70): string {
  const lines = cmd.trim().split('\n');
  const first = one(lines[0], n);
  return lines.length > 1 && !first.endsWith('…') ? `${first} …` : first;
}

/** The command under a described Bash title. */
export function bashDetails(input: any, cwd: string | undefined): string | undefined {
  if (!input.description) return undefined;
  return '$ ' + one(under(input.command, cwd), 90);
}

export function editStats(name: string, input: any): string | undefined {
  const lines = (s: unknown) => (s ? String(s).split('\n').length : 0);
  if (name === 'Edit') return `+${lines(input.new_string)} −${lines(input.old_string)}`;
  if (name === 'MultiEdit')
    return `${(input.edits ?? []).length} edits`;
  if (name === 'Write') return `${lines(input.content)} lines`;
  return undefined;
}

export function todoDetails(input: any): string {
  const mark = { completed: '☑', in_progress: '◐', pending: '☐' } as Record<string, string>;
  return (input.todos ?? [])
    .map((t: any) => `${mark[t.status] ?? '☐'} ${t.status === 'in_progress' ? t.activeForm ?? t.content : t.content}`)
    .join('  ');
}

/** Last few meaningful lines, like Claude Code's collapsed ⎿ output. */
export function summarizeOutput(name: string, text: string): string | undefined {
  const t = text.replace(/<\/?[a-z_-]+>/gi, '').trim();
  if (!t) return undefined;
  if (name === 'Read') return `${t.split('\n').length} lines`;
  if (name === 'Edit' || name === 'MultiEdit' || name === 'Write' || name === 'TodoWrite') return undefined;
  const lines = t.split('\n').filter((l) => l.trim());
  const tail = lines.slice(-4).join('\n');
  return lines.length > 4 ? `… +${lines.length - 4} lines\n${tail}` : tail;
}

export function fmtTokens(n: number) {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

/** A turn's footer and `!status`: model, mode, duration, context, the thread's running cost, a stale-build note. */
const kTokens = (n: number) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
/** A compaction's card while it runs, and once it is over (`after`: the context of the request that followed). */
export const COMPACTING = 'Compacting the conversation…';
export const compactedTitle = (before: number, after: number | undefined, ms: number) => `Compacted ${after ? `${kTokens(before)} → ${kTokens(after)}` : kTokens(before)} tokens in ${fmtDuration(ms)}`;

export function fmtStatus(s: { model?: string; effort?: string; speed?: string; mode: string; durMs?: number; ctxTokens: number; costUsd?: number }, note?: string) {
  return [
    (s.model ?? 'default').replace(/^claude-/, ''),
    s.effort, // only once `!effort` set one
    s.speed === 'standard' ? 'standard speed' : undefined, // fast, the default, goes unsaid
    s.mode !== 'bypassPermissions' ? s.mode : undefined, // as in the context bar
    s.durMs !== undefined ? fmtDuration(s.durMs) : undefined,
    s.ctxTokens ? `ctx ${fmtTokens(s.ctxTokens)}` : undefined,
    s.costUsd !== undefined ? `thread $${s.costUsd.toFixed(2)}` : undefined, // a running total: on a turn footer it read as that turn's cost
    note, // the runner's, when its build is stale
  ]
    .filter(Boolean)
    .join(' · ');
}
