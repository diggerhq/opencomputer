// What a prompt says in Slack: an approval (Allow / Allow for session / Deny,
// or a plan to approve) and a question (one button per option). Pure, so the
// runner's prompts (src/runner/prompts.ts) and the thread fold
// (thread-fold.ts) post the same message for the same ask. No node import.

import type { Block } from './message-writer.js';
import { relative, SEND_FILE_TOOL } from './tool-titles.js';

export const START_THREAD_TOOL = 'mcp__calvin__start_thread';
export const POST_THREAD_TOOL = 'mcp__calvin__post_thread';
export const PLAN_TITLE = 'Plan ready for review';

/** A button's id, `p:<base64url(sessionKey)>:<promptId>:<value>`: the bytes of src/action-ids.ts `encodeActionId`, without Buffer. */
export function actionId(sessionKey: string, promptId: string, value: string): string {
  const b64 = btoa(String.fromCharCode(...new TextEncoder().encode(sessionKey)));
  return `p:${b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}:${promptId}:${value}`;
}

/** The line under a prompt's buttons; `Waiting on <@asked> · ` first when a driver's message caused it. */
export const waitingLine = (asked: string | undefined, text: string) => (asked ? `Waiting on <@${asked}> · ${text}` : text);

/** How a plan approval names the mode it switched to. */
export const MODE_LABEL: Record<string, string> = { default: 'asking before edits', acceptEdits: 'auto-accepting edits', auto: 'auto mode', bypassPermissions: 'bypassing permissions' };

const context = (text: string) => ({ type: 'context', elements: [{ type: 'mrkdwn', text }] }) as Block;

export interface ApprovalPrompt {
  /** The session's button address and the prompt's id (its ask's). */
  key: string;
  id: string;
  tool: string;
  title: string;
  /** Said under the title: the call's description, or why it asks. */
  note?: string;
  preview?: string;
  plan: boolean;
  /** A plan in a thread that was not asking before it: one way to approve. */
  bypass?: boolean;
  /** `Allow <tool> for this session` is offered. */
  remember: boolean;
  asked?: string;
}

/** `head`: what stays of a plan once it is decided; `blocks`: the prompt. */
export function approvalPrompt(o: ApprovalPrompt): { head: Block[]; blocks: Block[] } {
  const buttons: { text: string; value: string; style?: 'primary' | 'danger' }[] = o.plan
    ? [
        ...(o.bypass
          ? [{ text: 'Approve', value: 'allow', style: 'primary' as const }]
          : [
              { text: 'Approve · auto-accept edits', value: 'accept', style: 'primary' as const },
              { text: 'Approve · ask before edits', value: 'allow' },
            ]),
        { text: 'Keep planning', value: 'deny' },
      ]
    : [{ text: 'Allow', value: 'allow', style: 'primary' }, ...(o.remember ? [{ text: `Allow ${o.tool} for this session`, value: 'always' }] : []), { text: 'Deny', value: 'deny', style: 'danger' }];
  const head = [{ type: 'section', text: { type: 'mrkdwn', text: `*${o.title}*${o.note ? `\n${o.note}` : ''}` } } as Block, ...(o.preview ? [{ type: 'markdown', text: o.preview } as Block] : [])];
  return {
    head,
    blocks: [
      ...head,
      {
        type: 'actions',
        elements: buttons.map((b) => ({ type: 'button', text: { type: 'plain_text', text: b.text }, action_id: actionId(o.key, o.id, b.value), value: b.value, ...(b.style ? { style: b.style } : {}) })),
      } as Block,
      context(waitingLine(o.asked, 'or reply here to decline and say what to do instead')),
    ],
  };
}

/** A decided plan: its head and what was decided. */
export const decidedPlan = (head: Block[], decided: string): Block[] => [...head, context(decided)];

export interface Question {
  header: string;
  text: string;
  options: { label: string; description?: string | null }[];
}

/** The questions, each with its answer or its buttons. `answers`: by question; `final`: no buttons; `shown`: what may be shown of a label. */
export function questionBlocks(o: { key: string; id: string; questions: Question[]; answers?: (string | undefined)[]; final?: boolean; shown?: (s: string) => string }): Block[] {
  const shown = o.shown ?? ((s) => s);
  return o.questions.flatMap((q, qi): Block[] => {
    const a = o.answers?.[qi];
    const head = { type: 'section', text: { type: 'mrkdwn', text: `*${q.header}* — ${q.text}${a ? `\n→ *${a}*` : ''}` } } as Block;
    if (a || o.final) return [head];
    return [
      head,
      { type: 'actions', elements: q.options.map((x, oi) => ({ type: 'button', text: { type: 'plain_text', text: shown(String(x.label)).slice(0, 75) }, action_id: actionId(o.key, o.id, `${qi}.${oi}`), value: `${qi}.${oi}` })) } as Block,
      ...(q.options.some((x) => x.description) ? [context(shown(q.options.map((x) => `*${x.label}*: ${x.description}`).join('  ·  ')).slice(0, 2900))] : []),
    ];
  });
}

/** The question prompt: the questions and the line under them. */
export const questionPrompt = (o: Parameters<typeof questionBlocks>[0] & { asked?: string }): Block[] => [...questionBlocks(o), context(waitingLine(o.asked, 'or reply here with your own answer'))];

/** `p` from `cwd` (node's path.relative(cwd, path.resolve(cwd, p)) for POSIX paths). */
const from = (cwd: string | undefined, p: string) => (cwd === undefined ? p : relative(cwd, p.startsWith('/') ? p : `${cwd}/${p}`));

/** What the prompt shows of the tool call: the command, the edit as a diff, the plan. */
// biome-ignore lint/suspicious/noExplicitAny: a tool's input is read by its tool's name
export function previewFor(name: string, input: any, cwd: string | undefined): string | undefined {
  const fence = (s: string, n = 2500) => '```\n' + (s.length > n ? s.slice(0, n) + '\n…' : s) + '\n```';
  switch (name) {
    case 'Bash':
      return fence(String(input.command ?? ''));
    case 'Edit':
      // A unified diff where the harness gives one (Codex's file changes); Claude's Edit gives old and new.
      if (typeof input.diff === 'string') return `\`${from(cwd, input.file_path ?? '')}\`\n` + fence(input.diff);
      return (
        `\`${from(cwd, input.file_path ?? '')}\`\n` +
        fence(
          String(input.old_string ?? '')
            .split('\n')
            .map((l) => '- ' + l)
            .join('\n') +
            '\n' +
            String(input.new_string ?? '')
              .split('\n')
              .map((l) => '+ ' + l)
              .join('\n'),
        )
      );
    case 'Write':
      return `\`${from(cwd, input.file_path ?? '')}\`\n` + fence(String(input.content ?? ''), 1500);
    case 'ExitPlanMode':
      return String(input.plan ?? '').slice(0, 11000);
    case START_THREAD_TOOL:
      return `↳ ${input.task ?? ''}${input.brief ? `\nBrief: \`${input.brief}\`` : ''}${input.under ? `\nUnder: ${input.under}` : ''}`;
    case POST_THREAD_TOOL:
      return `${input.thread ?? ''}\n` + fence(String(input.text ?? ''), 1500);
    case SEND_FILE_TOOL:
      return `\`${from(cwd, input.path ?? '')}\`` + (input.comment ? `\n> ${String(input.comment).slice(0, 500)}` : '');
    default:
      return fence(JSON.stringify(input, null, 2), 1500);
  }
}
