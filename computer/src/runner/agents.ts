// Subagents, like Claude Code's agents panel: one Slack message listing every
// subagent the session started, updated in place. It is a plain message, not
// part of the turn's stream, because background agents outlive the turn that
// launched them; their events keep arriving after it ends.
//
// A row per agent: status, name, type, what it is doing now (the harness's
// progress description or, with Claude's agentProgressSummaries, a
// model-written line), tool calls, tokens, elapsed. Stop while it runs; Result once done
// opens its final answer in a modal. Stopping is only ever one of these acts:
// interrupting a turn leaves its agents running (work 172).

import type { WebClient } from '@slack/web-api';
import type { KnownBlock } from '@slack/types';
import { randomUUID } from 'node:crypto';
import { type Agent, AGENT_ICON as ICON, headline, heardOf, panelBlocks, started } from '../../contracts/slack/agents-panel.js';
import type { TaskRecord } from './harness/types.js';
import type { Target } from './segment.js';
import { log } from '../log.js';

/** Panels waiting on their buttons, by panel id (action ids are `a:<panel>:<verb>:<task>`). */
export const panels = new Map<string, AgentsPanel>();

const RENDER_MS = 2500;
const TICK_MS = 5000;

export class AgentsPanel {
  readonly id = randomUUID().slice(0, 8);
  ts?: string;
  private agents = new Map<string, Agent>();
  private timer?: NodeJS.Timeout;
  private ticker?: NodeJS.Timeout;
  private chain: Promise<unknown> = Promise.resolve();
  /** Its turn may still end silent (silence.ts): nothing is posted until that is known. */
  private waiting: boolean;
  /** Its turn ended silent: never posted. */
  dropped = false;
  /** Of a panel that waits: its first message is out, or never will be. */
  readonly posted: Promise<void>;

  constructor(
    private client: WebClient,
    private target: Target,
    private stop: (taskId: string) => Promise<void>,
    after?: Promise<unknown>,
  ) {
    panels.set(this.id, this);
    this.waiting = !!after;
    this.posted = (after ?? Promise.resolve(false)).then(async (show) => {
      this.waiting = false;
      if (show) await this.write();
      else this.dropped = !!after;
    });
  }

  get running() {
    return [...this.agents.values()].some((a) => a.status === 'running');
  }

  /** Stops every agent still running, as their Stop buttons would; how many. */
  async stopAll() {
    const ids = [...this.agents.values()].filter((a) => a.status === 'running' && !a.stopping).map((a) => a.id);
    await Promise.all(ids.map((id) => this.onAction('stop', id, '')));
    return ids.length;
  }

  has(taskId: string) {
    return this.agents.has(taskId);
  }

  /** Feeds one subagent record; false when it is about an agent this panel doesn't hold. */
  onEvent(e: TaskRecord): boolean {
    if (e.state === 'started') {
      this.agents.set(e.id, started(e, Date.now()));
      this.render(true);
      this.ticker ??= setInterval(() => this.running ? this.render() : this.stopTicker(), TICK_MS);
      return true;
    }
    const a = this.agents.get(e.id);
    if (!a) return false;
    this.render(heardOf(a, e, Date.now()).now);
    return true;
  }

  async onAction(verb: string, taskId: string, triggerId: string) {
    const a = this.agents.get(taskId);
    if (!a) return;
    if (verb === 'stop' && a.status === 'running' && !a.stopping) {
      a.stopping = true;
      this.render(true);
      await this.stop(taskId).catch((e) => log.warn('stopTask', e?.message ?? e));
    }
    if (verb === 'result') await this.openResult(a, triggerId);
  }

  private stopTicker() {
    clearInterval(this.ticker);
    this.ticker = undefined;
  }

  private render(now = false) {
    if (this.waiting || this.dropped) return;
    if (now) clearTimeout(this.timer), (this.timer = undefined);
    else if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.write();
    }, now ? 0 : RENDER_MS);
  }

  private write(): Promise<unknown> {
    return (this.chain = this.chain.then(() => this.send()).catch((e) => log.warn('agents panel', e?.data?.error ?? e?.message ?? e)));
  }

  private async send() {
    const all = [...this.agents.values()];
    const blocks = panelBlocks(this.id, all, Date.now()) as KnownBlock[];
    const text = headline(all);
    if (!this.ts) {
      const r = await this.client.chat.postMessage({
        channel: this.target.channel,
        ...(this.target.threadTs ? { thread_ts: this.target.threadTs } : {}),
        text,
        blocks,
      });
      this.ts = r.ts;
    } else await this.client.chat.update({ channel: this.target.channel, ts: this.ts, text, blocks });
  }

  private async openResult(a: Agent, triggerId: string) {
    const text = a.result ?? '(no result)';
    const view = (blocks: KnownBlock[]) => ({
      type: 'modal' as const,
      title: { type: 'plain_text' as const, text: clip(a.name, 24) },
      close: { type: 'plain_text' as const, text: 'Close' },
      blocks: [
        { type: 'context', elements: [{ type: 'mrkdwn', text: `${ICON[a.status]} ${a.status}${a.type ? ` · ${a.type}` : ''}` }] } as KnownBlock,
        ...blocks,
      ],
    });
    try {
      await this.client.views.open({ trigger_id: triggerId, view: view([{ type: 'markdown', text: clip(text, 11900) } as KnownBlock]) });
    } catch (e: any) {
      // Fall back to plain mrkdwn sections where a markdown block isn't accepted.
      log.warn('result modal (markdown):', e?.data?.error ?? e?.message);
      const parts = (clip(text, 2900 * 20) ?? '').match(/[\s\S]{1,2900}/g) ?? [];
      await this.client.views
        .open({ trigger_id: triggerId, view: view(parts.map((p) => ({ type: 'section', text: { type: 'mrkdwn', text: p } }))) })
        .catch((e2: any) => log.warn('result modal:', e2?.data?.error ?? e2?.message));
    }
  }
}

function clip(s: string, n: number): string;
function clip(s: string | undefined, n: number): string | undefined;
function clip(s: string | undefined, n: number) {
  return s && s.length > n ? s.slice(0, n - 1) + '…' : s;
}
