// A Segment is one bot message in Slack that grows while the agent works.
// What to send and when is decided in contracts/slack/message-writer.ts, which makes no call;
// this file is its driver in the runner: it makes the calls, keeps the timer
// and the clock, and feeds each call's outcome back.
//
// Native mode uses Slack's streaming API (chat.startStream / appendStream /
// stopStream): text deltas become markdown_text chunks, tool calls become
// task_update chunks that flip in place from in_progress to complete. Pending
// chunks are coalesced and flushed on a timer so we stay under appendStream's
// rate limit while still feeling live.
//
// A task_update replaces a card's title and status but *appends* its details
// and output. So while a card is live everything that changes (details, timer,
// output summary) rides in the title; details and output are sent once the
// card is final, and later only as an extension of what was already sent.
//
// Slack ends a stream about 10 minutes after it starts. A real change after
// that continues in a new message; a timer tick alone does not, or a long wait
// (an unanswered question) would post a new message every 10 minutes.
//
// Edit mode is the fallback when streaming is unavailable: the whole segment
// is re-rendered as one markdown block and chat.update'd. A startStream
// refused for this message alone (a turn sent over the API, with no Slack
// message behind it) falls back for this message only; only a refusal that
// holds for every message (plan, scopes) turns streaming off for the runner.

import type { WebClient } from '@slack/web-api';
import type { KnownBlock } from '@slack/types';
import { log } from '../log.js';
import { clip } from '../../contracts/slack/message-render.js';
import { appendText, type Block, cards, endsWithText, type Input, type Intent, isEmpty, isFull, isOpened, type Item, openTasks, step, type Task, type Writer, writer } from '../../contracts/slack/message-writer.js';
import { placeholderWrites, queuedSince, textQueuedSince, textSources } from './surface-meter.js';
import { joined, type TextSource } from './text-source.js';

export type { Item, Task, TaskStatus } from '../../contracts/slack/message-writer.js';

/** The writer passes a caller's blocks through as it got them, typed only by `type`; here they are Slack's again. */
const slack = (blocks: Block[]) => blocks as KnownBlock[];

export interface Target {
  channel: string;
  threadTs?: string; // undefined = top-level (code channel)
  recipientUserId: string;
  recipientTeamId?: string;
}

const NATIVE_FLUSH_MS = Number(process.env.FLUSH_MS ?? 600);

let nativeStreaming = process.env.STREAMING !== 'off';

type Status = string | (() => string | undefined);

export class Segment {
  private w: Writer;
  private timer?: NodeJS.Timeout;
  /** The call out, through its outcome. */
  private busy?: Promise<void>;
  private closing?: Promise<boolean>;
  private settle?: (stopped: boolean) => void;
  /** Decided when the stream stops: a turn that began meanwhile keeps its working status. */
  private status?: Status;
  private decided?: { status?: string };
  /** When the oldest change not yet written was made (`performance.now()`); a timer tick is not a change. Telemetry only. */
  private since?: number;
  /** The same for the oldest model text not yet written (design 022, 8.2: Slack's text lag). Telemetry only. */
  private textSince?: number;
  /** Where that text came from, oldest to newest (text-source.ts). Telemetry only. */
  private source?: TextSource;

  /** `after`: nothing is posted before it settles (a session's intro, which must read above this message), and nothing at all when it says false (a silent turn's, silence.ts). */
  constructor(
    private client: WebClient,
    private target: Target,
    after?: Promise<unknown>,
  ) {
    this.w = writer({ streaming: nativeStreaming, flushMs: NATIVE_FLUSH_MS, gated: !!after });
    const ready = (show: unknown) => {
      if (show === 'withheld') {
        const now = performance.now(); // what was withheld on purpose waits for Slack only from here
        if (this.since !== undefined) this.since = now;
        if (this.textSince !== undefined) this.textSince = now;
        if (this.source) this.source = { ...this.source, withheldUntil: Date.now() };
      }
      this.feed({ type: 'release', show: show !== false, at: performance.now() });
    };
    after?.then(ready, () => ready(true));
  }

  get ts() {
    return this.w.ts;
  }

  get size() {
    return this.w.size;
  }

  get empty() {
    return isEmpty(this.w);
  }

  /** `source`: the model's deltas it came from, timed before any hold-back upstream (design 022, 8.2). */
  text(delta: string, source?: TextSource) {
    if (!delta || this.w.closed) return;
    const now = performance.now();
    this.since ??= now;
    this.textSince = Math.min(source?.made ?? now, this.textSince ?? now);
    if (source) this.source = joined(this.source, source);
    const wake = appendText(this.w, delta, now);
    if (wake !== undefined) this.arm(wake);
  }

  /** Tasks still running in this message (so a rotation can mark them as moved). */
  openTasks(): Task[] {
    return openTasks(this.w);
  }

  endsWithText() {
    return endsWithText(this.w);
  }

  /** Big enough that output should continue in a new message, at a point where the cut can't break markdown. */
  get full() {
    return isFull(this.w);
  }

  /** Cards that are steps: an opening card that ended as `✓ Started` is not one. */
  get cards() {
    return cards(this.w);
  }

  view(): readonly Item[] {
    return this.w.items;
  }

  /** `tick`: only the card's timer changed. */
  task(t: Task, opts: { tick?: boolean } = {}) {
    if (this.w.closed) return;
    const now = performance.now();
    if (!opts.tick) this.since ??= now;
    this.feed({ type: 'task', task: t, tick: opts.tick, at: now });
  }

  /**
   * Flush everything, finalize the message, optionally attach blocks (status
   * footer). A streaming message ends in one call: what is still pending goes
   * with chat.stopStream; if that fails, it is appended (or a new stream
   * opened) and the stream stopped as before. True when chat.stopStream
   * succeeded, so `sessionStatus` is set too.
   */
  close(opts: { blocks?: KnownBlock[]; sessionStatus?: Status } = {}): Promise<boolean> {
    if (this.closing) return this.closing.then(() => false);
    this.status = opts.sessionStatus;
    this.closing = new Promise((r) => (this.settle = r));
    this.feed({ type: 'close', blocks: opts.blocks, at: performance.now() });
    return this.closing;
  }

  /** Finalize without a footer and remove the message, if one was posted (a silent turn). */
  async discard() {
    await this.close();
    this.feed({ type: 'discard', at: performance.now() });
    await this.busy;
  }

  /** One step of the writer, and what it asks for: the timer, the close's answer, the next call. */
  private feed(input: Input) {
    const out = step(this.w, input);
    if (out.streaming === false) nativeStreaming = false;
    if (this.w.due === undefined && this.timer) this.timer = void clearTimeout(this.timer);
    if (out.wake !== undefined) this.arm(out.wake);
    if (out.intent) this.busy = this.run(out.intent);
    if (out.settled !== undefined) this.settle?.(out.settled);
    return out;
  }

  private arm(delay: number) {
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.feed({ type: 'wake', at: performance.now() });
    }, delay);
  }

  private async run(intent: Intent) {
    let input: Input;
    let failed: unknown;
    try {
      const r = await this.send(intent);
      input = { type: 'done', ts: r?.ts, at: performance.now() };
    } catch (e) {
      failed = e;
      const err = e as { data?: { error?: string }; message?: string };
      input = { type: 'failed', code: err?.data?.error, message: err?.message, at: performance.now() };
    }
    const out = this.feed(input);
    if (failed) this.report(intent, failed, out.streaming === false);
  }

  private report(intent: Intent, e: unknown, permanent: boolean) {
    const said = slackError(e);
    if (intent.op === 'start') log.warn(`startStream failed, falling back to edit mode${permanent ? '' : ' for this message'}:`, said);
    else if (intent.op === 'append') log.warn('appendStream failed, reopening stream:', said);
    else if (intent.op === 'stop' && intent.chunks.length) log.warn('stopStream with chunks failed, appending them first:', said);
    else if (intent.op === 'delete') log.warn('delete silent turn', said);
    else log.error('segment', (e as { data?: unknown })?.data ?? e);
  }

  /** The call an intent names, to this message's place in Slack. */
  private async send(i: Intent): Promise<{ ts?: string } | undefined> {
    await undefined; // a call goes out after what asked for it has returned, as when each waited its turn in a chain
    const t = this.target;
    const chat = this.client.chat;
    const again = (args: object) => (e: unknown) => (this.unstamp(args), Promise.reject(e));
    switch (i.op) {
      case 'start': {
        // thread_ts is typed as required; omitting it streams a top-level
        // message, which Slack allows in code channels.
        const args = {
          channel: t.channel,
          ...((t.threadTs ? { thread_ts: t.threadTs } : {}) as { thread_ts: string }),
          recipient_user_id: t.recipientUserId,
          ...(t.recipientTeamId ? { recipient_team_id: t.recipientTeamId } : {}),
          task_display_mode: 'timeline',
          chunks: i.chunks,
        };
        // Telemetry tells the opening card apart from the first real content (surface-meter.ts).
        if (i.placeholder) placeholderWrites.add(args);
        return chat.startStream(this.stamp(args)).catch(again(args));
      }
      case 'append': {
        const args = this.stamp({ channel: t.channel, ts: i.ts, chunks: i.chunks });
        return chat.appendStream(args).catch(again(args));
      }
      case 'stop': {
        this.decided ??= { status: typeof this.status === 'function' ? this.status() : this.status };
        const status = this.decided.status;
        const args = this.stamp({
          channel: t.channel,
          ts: i.ts,
          ...(i.chunks.length ? { chunks: i.chunks } : {}),
          ...(i.blocks ? { blocks: slack(i.blocks) } : {}),
          ...(status ? { session_status: status } : {}),
        });
        return chat.stopStream(args).catch(again(args));
      }
      case 'post': {
        const args = { channel: t.channel, ...(t.threadTs ? { thread_ts: t.threadTs } : {}), text: ' ', blocks: slack(i.blocks) };
        if (i.placeholder) placeholderWrites.add(args);
        return chat.postMessage(this.stamp(args));
      }
      case 'update':
        return chat.update(this.stamp({ channel: t.channel, ts: i.ts, text: ' ', blocks: slack(i.blocks) }));
      case 'delete':
        return void (await chat.delete({ channel: t.channel, ts: i.ts }));
    }
  }

  /** Mark a write's arguments with the age of the content it carries (surface-meter.ts); the content is then no longer waiting. */
  private stamp<T extends object>(args: T): T {
    if (this.since !== undefined) queuedSince.set(args, this.since);
    if (this.textSince !== undefined) textQueuedSince.set(args, this.textSince);
    if (this.source) textSources.set(args, this.source);
    this.since = this.textSince = this.source = undefined;
    return args;
  }

  /** A write failed and its content is pending again: it has been waiting since `args` was stamped, or earlier. */
  private unstamp(args: object) {
    const s = queuedSince.get(args);
    if (s !== undefined) this.since = Math.min(s, this.since ?? s);
    const t = textQueuedSince.get(args);
    if (t !== undefined) this.textSince = Math.min(t, this.textSince ?? t);
    const from = textSources.get(args);
    if (from) this.source = joined(from, this.source ?? from);
  }
}

const slackError = (e: unknown) => (e as { data?: { error?: string }; message?: string })?.data?.error ?? (e as Error)?.message;

const HISTORY_CHARS = 1200;
const HISTORY_LINES = 6;

/**
 * Earlier messages of a long turn, folded into one compact grey block. The
 * first folded message is edited into the history; later ones are deleted and
 * their lines appended, so a turn reads as: history, then a short live message.
 */
export class History {
  private ts?: string;
  private lines: string[] = [];
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    private client: WebClient,
    private target: Target,
  ) {}

  fold(seg: Segment) {
    this.lines.push(...summarize(seg.view()));
    const closing = seg.close();
    this.chain = this.chain
      .then(async () => {
        await closing;
        if (!seg.ts) return;
        if (!this.ts) this.ts = seg.ts;
        else await this.client.chat.delete({ channel: this.target.channel, ts: seg.ts });
        await this.client.chat.update({ channel: this.target.channel, ts: this.ts, text: ' ', blocks: this.blocks() });
      })
      .catch((e) => log.error('history', e?.data ?? e));
  }

  private blocks(): KnownBlock[] {
    const kept: string[] = [];
    let len = 0;
    for (let i = this.lines.length - 1; i >= 0 && kept.length < HISTORY_LINES; i--) {
      if (len + this.lines[i].length + 1 > HISTORY_CHARS) break;
      kept.unshift(this.lines[i]);
      len += this.lines[i].length + 1;
    }
    const dropped = this.lines.length - kept.length;
    if (dropped) kept.unshift(`_… ${dropped} earlier_`);
    return [{ type: 'context', elements: [{ type: 'mrkdwn', text: kept.join('\n') }] }];
  }
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * One line per narration with a count of the steps that followed it:
 * `text · 3 steps`. Step titles stay out; the narration says what happened,
 * and commands are noise once the turn has moved on.
 */
export function summarize(items: readonly Item[]): string[] {
  const lines: string[] = [];
  let steps = 0;
  let failed = 0;
  const flush = () => {
    if (!steps) return;
    const tag = `${steps} step${steps > 1 ? 's' : ''}${failed ? ` (${failed} failed)` : ''}`;
    if (lines.length) lines[lines.length - 1] += ` · ${tag}`;
    else lines.push(tag);
    steps = failed = 0;
  };
  for (const i of items) {
    if (i.kind === 'text') {
      const t = i.text.replace(/\s+/g, ' ').trim();
      if (!t) continue;
      flush();
      lines.push(esc(clip(t, 160)!));
      continue;
    }
    const t = i.task;
    if (isOpened(t)) continue;
    // A closed multi-step run is "Ran N steps · K failed".
    const m = /^Ran (\d+) steps(?: · (\d+) failed)?/.exec(t.title);
    steps += m ? Number(m[1]) : 1;
    failed += m ? Number(m[2] ?? 0) : t.status === 'error' || t.title.endsWith(' · failed') ? 1 : 0;
  }
  flush();
  return lines;
}
