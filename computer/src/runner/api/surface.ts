// Where a session renders (work 084): every call Session and its prompts make
// to show something to a person goes through a Surface. SlackSurface is
// today's SlackThread, unchanged, plus the factories for the live message
// (Segment), the folded history (History) and the subagents panel
// (AgentsPanel); NullSurface is a session with no Slack binding (created over
// the API), which renders nowhere and is read through its journal.
//
// Invariants:
// - SlackSurface adds no awaits and no calls: what Slack sees is exactly what
//   the session posted before the surface existed;
// - NullSurface never throws on a render and never reaches Slack. Its Segment,
//   History and AgentsPanel are real (the timeline keeps its card state in
//   them) and write into a client that answers every call and goes nowhere;
//   `upload` and `post` do nothing: the log's record is the delivery (design
//   022 5.1), and the app draws it.

import type { KnownBlock } from '@slack/types';
import type { WebClient } from '@slack/web-api';
import { AgentsPanel } from '../agents.js';
import type { Names } from '../names.js';
import { History, Segment, type Target } from '../segment.js';
import type { FileUpload } from '../send-file.js';
import { SlackThread, type SessionStatus } from '../thread.js';

/** What a session renders through. */
export interface Surface extends Names {
  /** Renders in Slack: reactions, names and the context bar mean something. */
  readonly slack: boolean;
  /** The Slack client; the runner replaces it when the bot token rotates. */
  client: WebClient;
  readonly target: Target;
  /** A new live message, streaming only once `after` settles; never when it says false. */
  segment(after: Promise<unknown>): Segment;
  history(): History;
  /** A subagents panel; `stop` stops one subagent; `after` as for `segment`. */
  panel(stop: (taskId: string) => Promise<void>, after?: Promise<unknown>): AgentsPanel;
  say(text: string): Promise<void>;
  /** A message sent from outside Slack, shown under Slack user `as.id`'s name and photo when Slack allows it, else `quoted`; never throws. */
  echo(quoted: string, as?: { id: string; text: string }): Promise<void>;
  /** Set while what the session shows waits for an echo, to go below it; a few seconds at most. */
  readonly echoed?: Promise<void>;
  post(text: string, blocks: KnownBlock[]): Promise<string>;
  update(ts: string, text: string, blocks: KnownBlock[], what?: string): Promise<void>;
  delete(ts: string, what?: string): Promise<void>;
  upload(f: FileUpload, before?: Promise<unknown>): Promise<void>;
  setStatus(status: SessionStatus): Promise<void>;
  rename(title: string): Promise<void>;
  showContext(s: { cwd: string; model?: string; mode: string; costUsd: number; ctxTokens: number }): Promise<void>;
  setDiffView(diff: string): Promise<void>;
  archive(): Promise<void>;
  /** `sessionKey`: for the Access button (work 112). */
  intro(threadId: string, sessionKey: string): Promise<void>;
  userName(id: string): Promise<string>;
  /** What the platform calls a person. */
  called(id: string, name: string | undefined): void;
}

/** The Slack conversation a session renders into: SlackThread, and what streams into it. */
export class SlackSurface extends SlackThread implements Surface {
  readonly slack = true;

  segment(after: Promise<unknown>) {
    return new Segment(this.client, this.target, after);
  }

  history() {
    return new History(this.client, this.target);
  }

  panel(stop: (taskId: string) => Promise<void>, after?: Promise<unknown>) {
    return new AgentsPanel(this.client, this.target, stop, after);
  }
}

/** A client that answers every Web API call `ok` and sends nothing. */
export function nullClient(): WebClient {
  let n = 0;
  const node = (): unknown =>
    new Proxy(() => {}, {
      get: (_, k) => (k === 'then' ? undefined : node()),
      apply: async () => ({ ok: true, ts: `0.${++n}` }),
    });
  return node() as WebClient;
}

/** A session with no Slack binding: renders nowhere. */
export class NullSurface implements Surface {
  readonly slack = false;
  client = nullClient();
  readonly target: Target = { channel: '', recipientUserId: '' };

  segment(after: Promise<unknown>) {
    return new Segment(this.client, this.target, after);
  }
  history() {
    return new History(this.client, this.target);
  }
  panel(stop: (taskId: string) => Promise<void>, after?: Promise<unknown>) {
    return new AgentsPanel(this.client, this.target, stop, after);
  }
  async say() {}
  async echo() {}
  async post() {
    return '';
  }
  async update() {}
  async delete() {}
  async upload() {}
  async setStatus() {}
  async rename() {}
  async showContext() {}
  async setDiffView() {}
  async archive() {}
  async intro() {}
  called() {}
  async userName(id: string) {
    return id;
  }
  async nameOf() {
    return undefined;
  }
  async where() {
    return 'the API';
  }
}

/** A surface passed in, or a Slack client to render through as a session always did. */
export const isSurface = (x: WebClient | Surface): x is Surface => x instanceof SlackSurface || x instanceof NullSurface;
