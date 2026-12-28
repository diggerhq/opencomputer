// The agents panel as Slack shows it: one message listing every subagent a
// session started, a row each (status, name, type, what it is doing now, tool
// calls, tokens, elapsed), with Stop while it runs and Result once it is done.
// Pure: the agents and the clock in, the message out. The runner's panel
// (src/runner/agents.ts) and the thread fold (thread-fold.ts) both show it
// with this.

import type { Block } from './message-writer.js';
import { fmtDuration } from './step-cards.js';
import { fmtTokens } from './tool-titles.js';

export type AgentStatus = 'running' | 'completed' | 'failed' | 'stopped';
export interface Agent {
  id: string;
  name: string;
  type?: string;
  background: boolean;
  status: AgentStatus;
  /** When it started and ended, on the clock `now` is read from. */
  start: number;
  end?: number;
  doing?: string;
  tools: number;
  tokens: number;
  result?: string;
  /** Its Stop was pressed; it has not ended yet. */
  stopping?: boolean;
}

/** A subagent's record, as a harness gives it (src/runner/harness/types.ts TaskRecord). */
export interface AgentRecord {
  id: string;
  state: 'started' | 'progress' | 'done' | 'failed' | 'stopped';
  title?: string;
  agentType?: string;
  background?: boolean;
  doing?: string;
  tools?: number;
  tokens?: number;
  result?: string;
  error?: string;
  durationMs?: number;
}

export const AGENT_ICON: Record<AgentStatus, string> = { running: '⏳', completed: '✅', failed: '❌', stopped: '⏹' };

export const started = (e: AgentRecord, now: number): Agent => ({
  id: e.id,
  name: e.title || 'Agent',
  ...(e.agentType ? { type: e.agentType } : {}),
  background: !!e.background,
  status: 'running',
  start: now,
  tools: 0,
  tokens: 0,
});

/** A later record of agent `a`. `now`: whether the panel should be written at once (its end) or may wait (progress). */
export function heardOf(a: Agent, e: AgentRecord, now: number): { now: boolean } {
  if (e.background) a.background = true;
  if (e.error) a.result ??= e.error;
  if (e.state === 'progress') {
    a.doing = e.doing || a.doing;
    a.tools = e.tools ?? a.tools;
    a.tokens = e.tokens ?? a.tokens;
    return { now: false };
  }
  if (a.status === 'running') {
    a.status = e.state === 'done' ? 'completed' : (e.state as AgentStatus);
    a.end ??= now;
    a.doing = undefined;
  }
  // A stopped agent's summary is just its description again.
  if (e.result && e.result !== a.name) a.result = e.result;
  if (e.durationMs !== undefined) {
    a.tools = e.tools ?? a.tools;
    a.tokens = e.tokens ?? a.tokens;
    a.end = a.start + e.durationMs;
  }
  return { now: true };
}

export function headline(all: Agent[]) {
  const by = (s: AgentStatus) => all.filter((a) => a.status === s).length;
  return [
    `${all.length} subagent${all.length === 1 ? '' : 's'}`,
    by('running') && `${by('running')} running`,
    by('completed') && `${by('completed')} done`,
    by('failed') && `${by('failed')} failed`,
    by('stopped') && `${by('stopped')} stopped`,
  ]
    .filter(Boolean)
    .join(' · ');
}

/** The panel's blocks. `panel`: what its buttons name it by (`a:<panel>:<verb>:<agent>`). */
export function panelBlocks(panel: string, all: Agent[], now: number): Block[] {
  const rows = all.slice(-45).map((a) => {
    const meta = [a.type, a.background ? 'background' : undefined].filter(Boolean).join(' · ');
    const stats = [a.tools ? `${a.tools} tool${a.tools === 1 ? '' : 's'}` : undefined, a.tokens ? `${fmtTokens(a.tokens)} tok` : undefined, fmtDuration((a.end ?? now) - a.start)].filter(Boolean);
    const line = a.status === 'running' ? [a.stopping ? 'stopping…' : a.doing, ...stats].filter(Boolean).join(' · ') : [preview(a.result), ...stats].filter(Boolean).join(' · ');
    const button = a.status === 'running' ? (a.stopping ? undefined : { text: 'Stop', verb: 'stop', style: 'danger' as const }) : a.result ? { text: 'Result', verb: 'result' } : undefined;
    return {
      type: 'section',
      text: { type: 'mrkdwn', text: clip(`${AGENT_ICON[a.status]} *${esc(a.name)}*${meta ? `  _${esc(meta)}_` : ''}\n${esc(line)}`, 2900) },
      ...(button
        ? {
            accessory: {
              type: 'button',
              text: { type: 'plain_text', text: button.text },
              action_id: `a:${panel}:${button.verb}:${a.id}`,
              ...(button.style ? { style: button.style } : {}),
            },
          }
        : {}),
    };
  });
  return [{ type: 'context', elements: [{ type: 'mrkdwn', text: `*Subagents* · ${headline(all)}` }] }, ...rows] as Block[];
}

function clip(s: string, n: number): string;
function clip(s: string | undefined, n: number): string | undefined;
function clip(s: string | undefined, n: number) {
  return s && s.length > n ? `${s.slice(0, n - 1)}…` : s;
}
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
/** First line of a result, for the row. */
const preview = (s?: string) => clip(s?.replace(/[*_`#>]/g, '').split('\n').find((l) => l.trim())?.trim(), 140);
