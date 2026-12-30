// Fork compaction (work 068 1c): a long conversation is compacted between
// turns, in a copy, so no turn waits for a summary. After a turn whose last
// request carried more than `compactAt` tokens (or after 40 min idle above
// 60k), a second harness starts on a fork of the conversation
// (`resume` + `forkSession` under an id chosen here), is sent `/compact`, and
// runs under its own small loop here, never Session's `onEvent`. When it
// finishes and nothing arrived meanwhile, Session adopts it: the fork's
// harness and inbox become the session's and its id is persisted, so a
// resume lands on the compacted conversation. If anything arrives first, the
// fork is dropped and deleted and the live harness answers as if nothing ran.
//
// A bot is renewed instead (design 028 5.4), at the same moment and dropped the
// same way: a new session is started, which begins with the Doc
// (start-block.ts), and that one is adopted. Its own thread first writes the Doc,
// in a fork that may do nothing else (doc-turn.ts). A conversation of it writes
// nothing: it waits until the bot's own thread was told all that was said in it,
// asking Org again every `recheckMs`. Where the Doc was not written, the thread
// is part of a bot no more, or Org's answers stay unreadable, `/compact` in a fork, as for any thread. A
// new session begins near the idle threshold (`startsAt`), so when idle a bot
// is renewed for what it has grown since.
//
// Measured (Claude Code 2.1.295): the live transcript is untouched by the
// fork; the fork file exists from the first moment, so a discarded fork is
// deleted by its id; `/compact` through streaming input compacts.
//
// Invariants:
// - the swap guard is JavaScript's single thread: every way into the session
//   (a message, a command, stop, a credential renewal, a permission request,
//   a turn beginning, the harness starting a request) calls `cancel()`
//   synchronously before it awaits anything, and the swap itself is
//   synchronous, so the two never interleave;
// - a turn that took a message mid-way arms no settle trigger: the harness may
//   hold that message over and start the next turn by itself, unseen until
//   its first token (measured: no echo of the held-over message, only
//   `system/status: requesting`, then 3 s to `message_start`);
// - a swap resets what the session knows (count, timers): the compacted
//   conversation is never forked again on the old count;
// - never started, nor swapped in, while a background command or subagent
//   runs: a swap closes the old harness, and they would end with it. (Only the
//   swap is held: the runner's own idle exit still ends them.) When they
//   finish, the harness mostly starts a turn, whose end asks again; for those
//   that end without one it looks again every `recheckMs`;
// - never adopted while a turn runs or a prompt is open, never more than one
//   fork, at most `perHour` attempts per hour and one per `cooldownMs`;
// - the fork's permission requests are denied until the swap (process.ts `deny`).

import { randomUUID } from 'node:crypto';
import { deleteSession, type Query } from '@anthropic-ai/claude-agent-sdk';
import { log } from '../../../log.js';
import type { CompactionFact } from '../../compaction.js';
import type { DocTurn } from '../../doc-turn.js';
import { applyContextWindow } from '../../context-window.js';
import type { StartBlock } from '../../start-block.js';
import type { SessionStatus } from '../../thread.js';
import { Inbox } from './inbox.js';
import type { HarnessSpec } from './process.js';
import { isNoTurn } from './translate.js';

/** Why a fork failed, as its event tells it: codes only, the words go to the log. */
type Failure = Pick<CompactionFact, 'error_type' | 'error_code'>;

/** API errors that ask to wait, not ones that say something is wrong. */
const LIMITED = new Set(['rate_limit', 'overloaded']);

/** What Claude Code answers when there is nothing to compact. */
const TOO_SHORT = 'Not enough messages';

export interface ShadowConfig {
  /** After a turn whose last request carried more than this, compact (0: never). */
  compactAt: number;
  /** …or after `idleMs` without a turn, above this. */
  idleAt: number;
  idleMs: number;
  /** A bot, whose new conversation starts with much of `idleAt` in it, is renewed when idle once it carries `growBy` more than it started with; `startsAt` where that was not seen. */
  growBy: number;
  startsAt: number;
  /** No new attempt within this of the last one, and at most `perHour` an hour. */
  cooldownMs: number;
  perHour: number;
  /** Wait this long after a turn ends, so its end-of-turn work goes first. */
  settleMs: number;
  /** Look again this often while background work is all that holds a fork. */
  recheckMs: number;
  /** A dropped fork's transcript is deleted this long after its process was told to go, and once more after its kill deadline. */
  deleteAfterMs: [number, number];
}

export const DEFAULT_SHADOW: ShadowConfig = {
  compactAt: 120_000,
  idleAt: 60_000,
  idleMs: 40 * 60_000,
  // Measured on Opus 5.5: 51,000 with a full Doc, 100 threads and the last messages, and 7,000 more of a workspace's own instructions.
  growBy: 30_000,
  startsAt: 60_000,
  cooldownMs: 2 * 60_000,
  perHour: 3,
  settleMs: 1_500,
  recheckMs: 60_000,
  // Agent SDK close(): abort, SIGTERM 2 s later, SIGKILL 5 s after that; Claude Code flushing on SIGTERM can rewrite the file.
  deleteAfterMs: [500, 8_000],
};

/** The config for a process: SP_COMPACT_AT overrides the threshold (0 turns fork compaction off). */
export function shadowConfig(env: NodeJS.ProcessEnv): ShadowConfig {
  const at = (env.SP_COMPACT_AT ?? '').trim();
  return /^\d+$/.test(at) ? { ...DEFAULT_SHADOW, compactAt: Number(at), idleAt: Math.min(DEFAULT_SHADOW.idleAt, Number(at)) } : DEFAULT_SHADOW;
}

let config = DEFAULT_SHADOW;
/** Set where the process starts (runner/main.ts, src/main.ts, fake-run). */
export function configureShadow(c: ShadowConfig) {
  config = c;
}

/** Both compactions from the process's environment: this one (SP_COMPACT_AT) and Claude Code's backstop (SP_CONTEXT_WINDOW). */
export function configureCompaction(env: NodeJS.ProcessEnv) {
  applyContextWindow(env);
  configureShadow(shadowConfig(env));
}

export interface ShadowState {
  kind: 'turn' | 'idle';
  /** The last request's context. */
  ctxTokens: number;
  busy: boolean;
  promptOpen: boolean;
  /** Background commands or subagents are running. */
  background: boolean;
  /** Start times of earlier attempts. */
  attempts: number[];
  now: number;
}

/** Whether to start a fork now; otherwise why not. */
export function shadowDue(c: ShadowConfig, s: ShadowState): { start: true } | { start: false; why: string } {
  if (!c.compactAt) return { start: false, why: 'off' };
  if (s.ctxTokens <= (s.kind === 'turn' ? c.compactAt : c.idleAt)) return { start: false, why: 'small' };
  if (s.busy) return { start: false, why: 'busy' };
  if (s.promptOpen) return { start: false, why: 'prompt' };
  if (s.background) return { start: false, why: 'background' };
  const recent = s.attempts.filter((t) => s.now - t < 60 * 60_000);
  if (recent.some((t) => s.now - t < c.cooldownMs)) return { start: false, why: 'cooldown' };
  if (recent.length >= c.perHour) return { start: false, why: 'hourly' };
  return { start: true };
}

/** What a fork needs from the session (Session implements it). */
export interface ShadowHost {
  readonly info: { cwd: string; sdkSessionId?: string };
  readonly isBusy: boolean;
  readonly openPrompt?: string;
  /** Background commands or subagents run in the session's harness. */
  readonly background: boolean;
  /** The first request's context of a conversation a renewal started, while the harness it started in runs. */
  readonly startedAt?: number;
  readonly hooks: { turns?: { compacted(f: CompactionFact): void }; start?: Pick<StartBlock, 'is' | 'docTurn' | 'mayStartAnew'> };
  /** A harness with the session's options, plus `extra`; `only`: it may write the Doc and nothing else. */
  harness(inbox: Inbox, extra: Partial<HarnessSpec>, only?: DocTurn): Query;
  /** Continue on `q`: its harness and inbox replace the session's, `sdkSessionId` persisted; `ctxTokens` is Claude Code's count of what is left. `anew`: a new conversation, with nothing in it. */
  adopt(q: Query, inbox: Inbox, sdkSessionId: string, ctxTokens: number, anew: boolean): void;
  setStatus(s: SessionStatus): unknown;
}

interface Attempt {
  /** The conversation it runs now, and the harness and inbox of it: one after the other in a renewal. */
  id: string;
  q?: Query;
  inbox: Inbox;
  trigger: 'shadow' | 'renewal';
  started: number;
  kind: 'turn' | 'idle';
  before: number;
  cancelled: boolean;
  deny: boolean;
}

interface Fields {
  type: string;
  subtype?: string;
  result?: string;
  errors?: string[];
  /** The API error an assistant message stands for. */
  error?: string;
  message?: { content?: unknown };
  compact_metadata?: { pre_tokens?: number; post_tokens?: number };
}

const SUMMARY_PREFIX = 'This session is being continued from a previous conversation';

export class ShadowCompaction {
  private attempts: number[] = [];
  private run?: Attempt;
  private ctx = 0;
  private settle?: NodeJS.Timeout;
  private idle?: NodeJS.Timeout;
  /** Org is being asked whether a conversation may start anew; another object, or none, once something arrived. */
  private asking?: object;
  /** This turn's end already told of a fork held by background work. */
  private held = false;

  constructor(
    private s: ShadowHost,
    private cfg: () => ShadowConfig = () => config,
    private now: () => number = Date.now,
  ) {}

  get running() {
    return !!this.run;
  }

  /**
   * A turn is ending; `ctx` is its last request's context. Not `settle`: a
   * message went into the turn and may be held over, so the harness could be
   * starting the next turn right now, unseen until its first token (the idle
   * trigger stays, and `cancel` drops a fork the moment that turn shows).
   */
  turnEnded(ctx: number, settle = true) {
    this.ctx = ctx;
    this.held = false;
    this.clearTimers();
    const c = this.cfg();
    if (settle) this.settle = setTimeout(() => this.consider('turn'), c.settleMs);
    this.idle = setTimeout(() => this.consider('idle'), c.idleMs);
    this.settle?.unref?.();
    this.idle.unref?.();
  }

  /** Something arrived for the session: drop a running fork at once. Synchronous (the swap guard). */
  cancel() {
    this.clearTimers();
    this.asking = undefined;
    const a = this.run;
    if (!a || a.cancelled) return;
    a.cancelled = true;
    this.run = undefined;
    log.info(`fork compaction ${a.id}: discarded`);
    this.end(a);
  }

  private clearTimers() {
    clearTimeout(this.settle);
    clearTimeout(this.idle);
  }

  /** `may`: what Org said of a conversation, just now. */
  private consider(kind: 'turn' | 'idle', may?: 'yes' | 'no') {
    if (this.run || this.asking || !this.s.info.sdkSessionId) return;
    const now = this.now();
    const role = may === 'no' ? 'thread' : (this.s.hooks.start?.is ?? 'thread');
    const c = this.cfg();
    const due = shadowDue(role !== 'thread' ? { ...c, idleAt: Math.max(c.idleAt, (this.s.startedAt ?? c.startsAt) + c.growBy) } : c, {
      kind,
      ctxTokens: this.ctx,
      busy: this.s.isBusy,
      promptOpen: !!this.s.openPrompt,
      background: this.s.background,
      attempts: this.attempts,
      now,
    });
    if (!due.start && due.why === 'background') return this.hold(kind);
    if (!due.start) return void (due.why !== 'small' && log.info(`fork compaction not started: ${due.why}`));
    if (role === 'conversation' && !may) return void this.ask(kind);
    const turn = role === 'self' ? this.s.hooks.start?.docTurn() : undefined;
    const renewal = role !== 'thread';
    this.attempts = [...this.attempts.filter((t) => now - t < 60 * 60_000), now];
    if (kind === 'idle') this.clearTimers();
    const a: Attempt = { id: randomUUID(), inbox: new Inbox(), trigger: renewal ? 'renewal' : 'shadow', started: now, kind, before: this.ctx, cancelled: false, deny: true };
    this.run = a;
    log.info(`fork compaction ${a.id}: started at ${this.ctx} tokens (${kind}${renewal ? ', a renewal' : ''})`);
    void this.s.setStatus('processing'); // housekeeping: the thread shows it is working
    void (renewal ? this.renew(a, turn) : this.compact(a));
  }

  /** A conversation is cleared only once what was said in it is kept: nothing of it is lost, so nothing is started before Org says so. */
  private async ask(kind: 'turn' | 'idle'): Promise<void> {
    const asking = (this.asking = {});
    const may = await this.s.hooks.start!.mayStartAnew();
    if (this.asking !== asking) return;
    this.asking = undefined;
    if (may === 'later') return this.again(kind);
    this.consider(kind, may);
  }

  /** Looks again in a while. */
  private again(kind: 'turn' | 'idle') {
    clearTimeout(this.settle);
    this.settle = setTimeout(() => this.consider(kind), this.cfg().recheckMs);
    this.settle.unref?.();
  }

  /** Starts the attempt's next conversation, under an id of its own. */
  private start(a: Attempt, extra: Partial<HarnessSpec> = {}, only?: DocTurn): Query {
    (a.id = randomUUID()), (a.inbox = new Inbox());
    return (a.q = this.s.harness(a.inbox, { newId: a.id, deny: () => a.deny, ...extra }, only));
  }

  private say(a: Attempt, content: string) {
    a.inbox.push({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null } as never);
  }

  /** A bot's: a new session. With `turn`, its own thread's, whose Doc is written in a fork first. */
  private async renew(a: Attempt, turn?: DocTurn): Promise<void> {
    if (turn && !(await this.kept(a, turn))) return;
    try {
      await this.start(a, { sdkSessionId: undefined }).initializationResult();
    } catch (e) {
      if (a.cancelled) return this.drop(a, 'discarded');
      log.warn(`fork compaction ${a.id}: no new conversation: ${(e as Error)?.message ?? e}`);
      return this.drop(a, 'failed', undefined, undefined, { error_type: 'harness_error', error_code: 'exited' });
    }
    this.swap(a);
  }

  /** Whether the Doc was written and the thread is still a bot's; the attempt goes on as `/compact` where not. */
  private async kept(a: Attempt, turn: DocTurn): Promise<boolean> {
    const why = await this.write(a, turn);
    if (a.cancelled) return this.drop(a, 'discarded'), false;
    if (turn.proposed) {
      // As a published bot's always is: its owner has the change to decide on, and the session goes on from its summary.
      log.info(`fork compaction ${a.id}: the Doc's change was offered to its owner, compacting`);
      this.report(a, 'proposed');
      a.started = this.now();
    } else if (why) {
      log.warn(`fork compaction ${a.id}: the Doc was not written, compacting instead: ${why.slice(0, 300)}`);
      this.report(a, 'failed', undefined, undefined, undefined, { error_type: 'harness_error', error_code: 'doc_not_written' });
      a.started = this.now();
    } else {
      // Asked now: a thread that is a bot no more goes on from its summary, as any does.
      const may = await this.s.hooks.start?.mayStartAnew();
      if (a.cancelled) return this.drop(a, 'discarded'), false;
      if (may === 'yes') return true;
    }
    a.trigger = 'shadow';
    void this.compact(a);
    return false;
  }

  /** The Doc turn, in a fork that is dropped when it is over; why the Doc was not written, if so. */
  private async write(a: Attempt, turn: DocTurn): Promise<string | undefined> {
    let why = 'Claude Code ended without a result';
    try {
      const message = await turn.message();
      if (a.cancelled) return why;
      const q = this.start(a, { deny: () => true }, turn);
      this.say(a, message);
      for (;;) {
        const r = await q.next();
        if (r.done || a.cancelled || turn.over) break; // the write is all that is waited for
        const m = r.value as unknown as Fields;
        if (m.type !== 'result' || isNoTurn(m)) continue;
        why = m.result || m.errors?.join('; ') || (m.subtype ?? 'unknown');
        break;
      }
    } catch (e) {
      why = (e as Error)?.message ?? String(e);
    }
    if (a.cancelled) return why; // closed, and dropped by the caller
    if (a.q) this.end(a), this.deleteLater(a.id);
    a.q = undefined;
    return turn.saved ? undefined : turn.over ? 'given up: its writes were refused, or it called other tools' : why;
  }

  /** Background work holds the fork: say so once per turn end, and look again until it is done or something arrives. */
  private hold(kind: 'turn' | 'idle') {
    this.again(kind);
    if (this.held) return;
    this.held = true;
    log.info('fork compaction not started: background');
    this.s.hooks.turns?.compacted({ trigger: 'shadow', outcome: 'skipped', reason: 'background', before_tokens: this.ctx, paused_turn: false, duration_ms: 0, between_turns: true });
  }

  /** `/compact` in a fork, under its own loop: reads up to the result, then swaps or drops it. Never reads past the result. */
  private async compact(a: Attempt): Promise<void> {
    let pre: number | undefined;
    let post: number | undefined;
    let summary: number | undefined;
    let api: string | undefined;
    let code = 'ended';
    let why = 'Claude Code ended without a result';
    try {
      const q = this.start(a);
      this.say(a, '/compact');
      for (;;) {
        const r = await q.next();
        if (r.done || a.cancelled) break;
        const m = r.value as unknown as Fields;
        if (m.type === 'system' && m.subtype === 'compact_boundary') (pre = m.compact_metadata?.pre_tokens), (post = m.compact_metadata?.post_tokens);
        else if (m.type === 'user' && summary === undefined) {
          const text = textOf(m.message?.content);
          if (text.startsWith(SUMMARY_PREFIX)) summary = text.length;
        } else if (m.type === 'assistant' && m.error) api = m.error;
        else if (m.type === 'result' && !isNoTurn(m)) {
          if (m.subtype === 'success' && pre !== undefined && !a.cancelled) return this.swap(a, { pre, post, summary });
          why = m.result || m.errors?.join('; ') || `${m.subtype} without a compaction`;
          code = m.subtype !== 'success' ? (m.subtype ?? 'unknown') : why.startsWith(TOO_SHORT) ? 'too_short' : 'no_compaction';
          break;
        }
      }
    } catch (e) {
      why = (e as Error)?.message ?? String(e);
      code = 'exited';
    }
    if (a.cancelled) return this.drop(a, 'discarded', pre, post);
    log.warn(`fork compaction ${a.id}: failed: ${why.slice(0, 300)}`);
    this.drop(a, 'failed', pre, post, { error_type: !api ? 'harness_error' : LIMITED.has(api) ? 'provider_rate_limited' : 'provider_error', error_code: api ?? code });
  }

  /** Continues on the attempt's conversation: `made` by a compaction, or a new one. */
  private swap(a: Attempt, made?: { pre: number; post?: number; summary?: number }) {
    const { pre, post, summary } = made ?? {};
    // Synchronous from here: nothing can arrive between the check and the adoption.
    if (a.cancelled || this.s.isBusy || this.s.openPrompt || this.s.background) {
      if (!a.cancelled) this.cancel();
      return this.drop(a, 'discarded', pre, post);
    }
    this.run = undefined;
    a.deny = false;
    // The compacted conversation is what the session has now: no idle trigger left over from the long one.
    this.clearTimers();
    this.ctx = post ?? 0;
    this.s.adopt(a.q!, a.inbox, a.id, this.ctx, !made);
    log.info(`fork compaction ${a.id}: swapped in (${made ? `${pre} → ${post} tokens` : 'a new conversation'})`);
    void this.s.setStatus('active');
    this.report(a, 'swapped', pre, post, summary);
  }

  private drop(a: Attempt, outcome: 'discarded' | 'failed', pre?: number, post?: number, error?: Failure) {
    if (this.run === a) this.run = undefined;
    if (!a.cancelled) {
      a.cancelled = true;
      this.end(a);
      void this.s.setStatus('active');
    }
    if (a.q) this.deleteLater(a.id);
    this.report(a, outcome, pre, post, undefined, error);
  }

  /** Interrupted first: a closed process has 2 s left, in which a model still at work would go on asking. */
  private end(a: Attempt) {
    void a.q?.interrupt().catch(() => {});
    a.q?.close();
  }

  /** The fork's process is going; its transcript goes with it, deleted again once the process is surely gone. */
  private deleteLater(id: string) {
    for (const ms of this.cfg().deleteAfterMs) setTimeout(() => this.deleteFork(id, ms), ms).unref?.();
  }

  private deleteFork(id: string, after: number) {
    deleteSession(id, { dir: this.s.info.cwd }).then(
      () => void (after > 1000 && log.info(`fork compaction ${id}: transcript rewritten after its first delete; deleted again`)),
      (e: Error) => void (!/not found/i.test(e?.message ?? '') && log.warn(`fork compaction ${id}: delete failed:`, e?.message ?? e)),
    );
  }

  private report(a: Attempt, outcome: string, pre?: number, post?: number, summary?: number, error?: Failure) {
    this.s.hooks.turns?.compacted({
      trigger: a.trigger,
      outcome,
      reason: a.kind,
      before_tokens: pre ?? a.before,
      ...(post !== undefined ? { post_tokens: post } : {}),
      ...(summary !== undefined ? { summary_chars: summary } : {}),
      paused_turn: false,
      duration_ms: this.now() - a.started,
      between_turns: true,
      ...error,
    });
  }
}

function textOf(c: unknown): string {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((b) => (b && typeof b === 'object' && 'text' in b ? String((b as { text: unknown }).text) : '')).join('');
  return '';
}
