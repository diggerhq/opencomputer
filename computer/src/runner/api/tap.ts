// The tap (work 084): what a Session does, as the API's journal records it.
// Session calls it at the four places a turn's story is decided (a message
// sent, a turn begun, a turn ended, every harness record); the tap turns that
// into `message.*`, `turn.*`, `tool.*`, `message.completed`,
// `reasoning.completed`, `usage.recorded`, `subagent.*`, `session.*` events and
// the deltas, through the session's log (src/api/session-log.ts).
//
// Invariants:
// - a turn opens where Session's opens (beginTurn: a message, or the first
//   output of a turn the harness started on its own) and ends where Session's
//   ends: exactly one `turn.started` and one ending per turn, in that order;
// - every call a turn started is settled before its ending (`tool.failed`
//   with `settledBy` the ending's type);
// - the tap never throws into the session: a failure to record is logged, and
//   Slack renders exactly as it would without it;
// - nothing here touches Slack.

import path from 'node:path';
import { log as logger, log } from '../../log.js';
import type { EventDataOf } from '../../api/schema-events.js';
import type { Actor, TurnError } from '../../api/schema-objects.js';
import type { SessionLog } from '../../api/session-log.js';
import type { ApiAttachment } from '../../protocol.js';
import { mintId } from '../../session-ids.js';
import { toolTitle } from '../format.js';
import type { HarnessEvent } from '../harness/types.js';
import type { Mentioned } from '../names.js';
import { Unmarking, unmarked } from '../silence.js';
import { Anchors } from '../anchor.js';
import { earlier } from '../earlier.js';
import { Asks } from './asks.js';
import { type PersonFile, TakenFiles, type Waiting } from './person-files.js';
import { CallRecords } from './call-records.js';
import { type CardLog, cardLog } from './cards.js';
import { type FileLog, fileLog } from './files.js';
import { PreparingCalls } from './preparing.js';
import { aside, type Closes, messageOrigin } from './received.js';
import { type Settings, SettingsLog } from './settings-log.js';
import { Subagents } from './subagents.js';
import { clip, TOOL_JSON_MAX } from './tool-json.js';

export type IfBusy = 'queue' | 'steer' | 'interrupt';

/** A message that came through the API, as Session.send passes it on. */
export interface SentFrom {
  actor: Actor;
  /** The turn it starts; a steer: its own id (its `message.received`'s `messageId`). */
  turnId?: string;
  ifBusy?: IfBusy;
  /** Its `message.received` is in the log already (queued, or recorded by the host's writer). */
  recorded?: boolean;
  /** The turn it interrupts, as it was when the interrupt began (the harness may end it before the message is recorded). */
  interrupts?: string;
  /** The message's attachments (work 126), as its `message.received` records them; absent: none. */
  attachments?: ApiAttachment[];
  /** The surface it was typed on (design 022 3.1), from the `api` frame; absent: no surface sent it. */
  surfaceId?: string;
  /** A Slack message's files (design 022 5.3, slack-files.ts): entries on its `message.received`, copied when the agent takes the turn. */
  personFiles?: PersonFile[];
  /** No person wrote it (026 5.7): who did, as the model is told (not-the-persons.ts); absent: a person. */
  sender?: string;
}

/** What the tap needs from the runner. */
export interface TapHost {
  cwd(): string;
  /** `s` as it may be shown (display.ts): the records arrive so, a call's input does not. */
  shown(s: string): string;
  settings(): Settings;
  /** A Slack user as the API names people. */
  actorOf(slackUserId: string | undefined): Actor;
  /** A turn ended (called off Session.endTurn): the api delivers what waits. */
  idle(): void;
  now?: () => number;
  /** The agent took the turn people's Slack files came with: they are copied into the store (slack-files.ts). */
  copyPersonFiles?(files: Waiting[]): void;
}

/** Who did it: a Slack user (their Slack id) or an API actor. Absent: the session itself. */
export type By = string | Actor;

/** SessionHooks.api: what Session calls. */
export interface SessionTap {
  event(e: HarnessEvent): void;
  /** `mentioned`: how the Slack message names the agent. Absent outside Slack. */
  sent(text: string, slackUser: string | undefined, steer: boolean, from?: SentFrom, mentioned?: Mentioned): void;
  /** A message sent while prompts are open (prompt-replies.ts), closing the asks named: its `message.received` seq. */
  replied(text: string, slackUser: string | undefined, closes: Closes, from?: SentFrom, mentioned?: Mentioned): number;
  began(): void;
  /** The running turn is asked to stop: it is `cancelling` in the log before anything the stop closes. */
  stopping(by?: By, reason?: Tap['cancelling']): void;
  /** `session.updated` for the settings that changed since the log last said. */
  syncSettings(by?: By): void;
  /** `silent`: as silence.ts judged it. `detail`: the harness's word for the failure, filtered (display.ts). */
  ended(failure?: string, silent?: boolean, detail?: string): void;
  readonly asks: Asks;
  /** send_file's record (files.ts). */
  readonly files: FileLog;
  /** post_card's record (cards.ts). */
  readonly cards: CardLog;
  /** The log's id of the harness's open text block `id`, for telemetry to name it. */
  textItem?(id: string): string;
  /** The last messages of the conversation, for one that goes on from them (../earlier.ts). */
  earlier(): string;
}

const LAUNCHERS = new Set(['Task', 'Agent']);

interface Call {
  toolName: string;
  callId: string;
  parentCallId: string | null;
  subagentId: string | null;
  title: string;
  started: number;
  turnId: string;
}

interface OpenTurn {
  id: string;
  started: number;
  texts: string[];
  firstTokenMs: number | null;
  error?: Extract<HarnessEvent, { t: 'error' }>; context?: boolean;
  /** The provider refused the turn for credits: the harness ends it as done, with nothing said (claude/translate.ts). */
  credits?: boolean;
}

/** A turn the provider refused for credits, as the log tells it: the app and the desktop app have no paywall of their own to post (Slack's is the gateway's). */
const CREDITS: TurnError = { code: 'model_rejected', message: 'This turn stopped: there are no credits left to run it on.', detail: 'credits' };

/** What the agent said in a turn, however it ended. */
const said = (t: OpenTurn) => t.texts.join('\n\n') || null;
const count = (n: number | undefined) => Math.max(0, Math.round(n ?? 0));

export class Tap implements SessionTap {
  readonly asks: Asks;
  readonly files: FileLog;
  readonly cards: CardLog;
  readonly subagents: Subagents;
  /** The calls in flight with the seq of their `tool.started`, for the anchor of what a tool raises (anchor.ts). */
  readonly anchors: Anchors;
  /** The turn running now, as the journal knows it. */
  cur?: OpenTurn;
  /** The turn the next `began` opens: a message sent while none ran, or one that interrupts the running one. */
  private next?: string;
  private calls = new Map<string, Call>();
  private blocks = new Map<string, number>(); // thinking block → its start
  private unmarking = new Map<string, Unmarking>(); // text block, while it streams (silence.ts)
  /**
   * A text or thinking block's `blockId` in the log, by the harness's id for it. Minted per block: the harness's id is
   * only unique within one model message (Claude's is the block's index), and readers key a block by `blockId` across
   * the session (the hub drops deltas of a completed key, the SDK and the surface hold text per `blockId`), so a later
   * block reusing an index must not reuse its id.
   */
  private blockIds = new Map<string, string>();
  private lastBlock: { text?: string; thinking?: string } = {};
  private preparing: PreparingCalls;
  private costTotal = 0;
  private usedTokens: number | null = null;
  private rateAttempt = 0;
  /** The turn whose compaction's start is recorded: the harness repeats its status while it runs. */
  private compacting?: string;
  /** A background subagent that ended while no turn ran: the harness may start one for it. */
  private woke?: string;
  private status: string;
  private settings: SettingsLog;
  /** Why the running turn is being stopped, where a person asked. */
  cancelling?: 'interrupted' | 'withdrawn';
  private steers: { actor: Actor; seq: number; messageId?: string }[] = []; // delivered to the running turn, not yet taken: `turn.steered` waits for the next request
  /** People's Slack files waiting for the agent to take their turn (design 022 5.3). */
  private personFiles = new TakenFiles((files) => this.h.copyPersonFiles?.(files));

  constructor(
    readonly log: SessionLog,
    private h: TapHost,
  ) {
    this.status = log.fold.status;
    this.anchors = new Anchors(() => this.cur?.id);
    this.settings = new SettingsLog(log.fold.session().settings, () => h.settings(), (changes, actor) => {
      // Journal redaction covers data only. Keep identity intact and filter the actor's display strings.
      const by = actor && { ...actor, name: h.shown(actor.name), client: actor.client && h.shown(actor.client) };
      // A subscriber can throw after the journal has committed the change.
      const before = log.lastSeq;
      return this.append('session.updated', { changes }, null, by) || log.lastSeq - before;
    });
    this.asks = new Asks({
      sessionId: log.sessionId,
      turnId: () => this.turnId(),
      record: (type, ask, actor) => this.append(type, { ask }, ask.turnId, actor),
      actorOf: (u) => h.actorOf(u),
      changed: (open) => this.setStatus(open ? 'waiting' : this.cur ? 'running' : 'idle'),
      now: () => this.now(),
    });
    this.subagents = new Subagents({
      sessionId: log.sessionId,
      record: (type, subagent) => {
        this.append(type, { subagent }, subagent.turnId);
        // Claude Code starts a turn of its own when a background subagent ends
        // (/tmp/build084/claude-subagent-selfstart.ndjson): that turn is the subagent's.
        if (type === 'subagent.ended' && subagent.background) this.woke = subagent.id;
      },
      keep: (id, result) => {
        try {
          this.log.journal.keepResult(id, result);
        } catch (e) {
          logger.warn(`subagent ${id}: its whole result was not kept:`, (e as Error).message);
        }
      },
      progress: (s) => this.log.delta({ type: 'subagent.progress', turnId: s.turnId, data: { subagentId: s.id, activity: s.activity, toolCalls: s.toolCalls, tokens: s.tokens } }),
      launcher: () => {
        const turnId = this.turnId();
        const call = [...this.calls.values()].reverse().find((c) => LAUNCHERS.has(c.toolName) && !this.subagents.linked(c.callId));
        return { turnId, callId: call?.callId ?? null };
      },
      now: () => this.now(),
    });
    const shown = new CallRecords({
      append: (type, data, turnId) => this.appended(type, data, turnId),
      callOf: (id) => this.calls.get(id),
      turnId: () => this.cur?.id ?? null,
      tailAfter: (n) => this.log.journal.tailTurnsAfter(n),
      read: (a, l) => this.log.journal.read(a, l),
    });
    this.files = fileLog(log.sessionId, shown);
    this.cards = cardLog(shown);
    this.preparing = new PreparingCalls(
      (data) => this.log.delta({ type: 'tool.preparing', turnId: this.cur?.id ?? null, data }),
      () => this.now(),
      (p) => (path.isAbsolute(p) ? path.relative(h.cwd(), p) || p : p),
      (s) => h.shown(s),
    );
  }

  earlier() {
    return earlier(this.log.journal);
  }

  private now() {
    return this.h.now?.() ?? Date.now();
  }

  /** A message's `message.received`, appended; its Slack files wait for the agent to take `turnId`. Its seq (0 when refused). */
  private received(data: EventDataOf<'message.received'>, turnId: string, actor: Actor, from?: SentFrom): number {
    const e = this.appended('message.received', data, turnId, actor);
    if (e) this.personFiles.received(e.id, turnId, from?.personFiles, data.delivery === 'steered');
    return e?.seq ?? 0;
  }

  /** Append one event; returns its seq (0 when the log refused it). */
  append(type: string, data: unknown, turnId: string | null = this.cur?.id ?? null, actor: Actor | null = null): number {
    return this.appended(type, data, turnId, actor)?.seq ?? 0;
  }

  /** Append one event; returns it as stored (undefined when the log refused it). */
  private appended(type: string, data: unknown, turnId: string | null, actor: Actor | null = null) {
    try {
      return this.log.append(type, data, { turnId, actor });
    } catch (e) {
      log.error(`journal ${type}`, e);
      return undefined;
    }
  }

  setStatus(to: string) {
    if (to === this.status) return;
    this.append('session.status_changed', { from: this.status, to }, null);
    this.status = to;
  }

  private actor(by?: By): Actor | null {
    return typeof by === 'string' ? this.h.actorOf(by) : (by ?? null);
  }

  syncSettings(by?: By) {
    this.settings.sync(this.actor(by));
  }

  stopping(by?: By, reason: Tap['cancelling'] = 'interrupted') {
    if (!this.cur) return;
    this.cancelling ??= reason; // a Slack `!!` may have set it: the turn still goes `cancelling`
    if (this.log.fold.turn(this.cur.id)?.status !== 'cancelling') this.append('turn.status_changed', { from: 'running', to: 'cancelling' }, this.cur.id, this.actor(by));
  }

  /** The running turn's id, opening one if none runs (an ask always belongs to a turn). */
  turnId(): string {
    if (!this.cur) this.began();
    return this.cur!.id;
  }

  // ---------------------------------------------------------------- Session's calls

  sent(text: string, slackUser: string | undefined, steer: boolean, from?: SentFrom, mentioned?: Mentioned) {
    const actor = from?.actor ?? this.h.actorOf(slackUser);
    this.asks.closeReadySecrets(actor);
    if (steer && this.cur) {
      if (from?.recorded) return;
      const named = from?.turnId ? { messageId: from.turnId } : {};
      const seq = this.received({ input: text, ifBusy: 'steer', delivery: 'steered', interruptedTurnIds: [], declinedAskIds: [], ...named, ...messageOrigin(from), ...aside(mentioned) }, this.cur.id, actor, from);
      this.steers.push({ actor, seq, messageId: from?.turnId });
      return;
    }
    const id = from?.turnId ?? mintId('tn');
    const stopping = from?.interrupts ?? this.cur?.id;
    const interrupted = stopping ? [stopping] : [];
    if (this.cur) this.cancelling ??= 'interrupted';
    if (!from?.recorded) {
      const ifBusy = from?.ifBusy ?? (interrupted.length ? 'interrupt' : 'steer');
      this.received({ input: text, ifBusy, delivery: 'started', interruptedTurnIds: interrupted, declinedAskIds: [], ...messageOrigin(from), ...aside(mentioned) }, id, actor, from);
    }
    if (this.next && this.next !== id) this.personFiles.moved(this.next, id); // the one it replaces never begins
    this.next = id;
  }

  /** A steer sent as `messageId` that the agent has not taken in yet. */
  unread(messageId: string): boolean {
    return !!this.cur && this.steers.some((s) => s.messageId === messageId);
  }

  /** The harness gave back the unread steer `messageId` (turns.cancel): it leaves the turn, as if never sent. */
  withdrawn(messageId: string, actor: Actor): number {
    const i = this.steers.findIndex((s) => s.messageId === messageId);
    if (i < 0 || !this.cur) return 0;
    const [s] = this.steers.splice(i, 1);
    return this.append('message.withdrawn', { messageSeq: s.seq, messageId }, this.cur.id, actor);
  }

  replied(text: string, slackUser: string | undefined, closes: Closes, from?: SentFrom, mentioned?: Mentioned): number {
    const actor = from?.actor ?? this.h.actorOf(slackUser);
    const named = from?.turnId ? { messageId: from.turnId } : {};
    const data = { input: text, ifBusy: from?.ifBusy ?? 'steer', delivery: 'steered' as const, interruptedTurnIds: [], ...closes, ...named, ...messageOrigin(from), ...aside(mentioned) };
    const seq = this.received(data, this.turnId(), actor, from);
    this.steers.push({ actor, seq });
    return seq;
  }

  began() {
    if (this.cur) return;
    const id = this.next ?? mintId('tn');
    const by = this.next ? undefined : this.woke;
    this.next = this.woke = undefined;
    this.syncSettings();
    this.cur = { id, started: this.now(), texts: [], firstTokenMs: null };
    this.personFiles.steeredInto(id); // the steers the last turn did not take: the harness starts this one with them
    const { model, effort, mode } = this.h.settings(); // speed is the session's only (session.updated), not a turn's
    this.append('turn.started', { cwd: this.h.cwd(), model, effort, mode, trigger: by ? 'subagent' : 'message', subagentId: by ?? null }, id);
    this.setStatus(this.asks.openIds().length ? 'waiting' : 'running');
  }

  ended(failure?: string, silent = false, detail?: string) {
    const t = this.cur;
    if (!t) return;
    const reason = this.cancelling;
    const cancelled = failure === 'interrupted' || (failure === 'error_during_execution' && (reason || !t.error));
    const ending = !failure && !t.credits ? 'turn.completed' : cancelled ? 'turn.cancelled' : 'turn.failed';
    for (const id of [...this.unmarking.keys()]) this.rest(id, t.id); // a stopped turn never sees its text block end
    this.settle(t.id, ending);
    if (ending === 'turn.completed')
      this.append('turn.completed', { text: said(t), durationMs: count(this.now() - t.started), silent }, t.id);
    else if (ending === 'turn.cancelled') this.append('turn.cancelled', { reason: reason ?? 'interrupted', forced: false, input: null, text: said(t) }, t.id);
    else if (!failure) this.append('turn.failed', { error: CREDITS, text: said(t) }, t.id);
    else this.append('turn.failed', { error: { ...this.failure(failure, t), ...(detail ? { detail } : {}) }, text: said(t) }, t.id);
    this.closeTurn();
  }

  /**
   * A message the runner may not run (no model route: model-access.ts's refusal): its turn starts and fails at once
   * with the reason, `model_unavailable`, and the harness never sees it.
   */
  refused(text: string, from: SentFrom, reason: string) {
    if (this.cur) return;
    this.sent(text, undefined, false, from);
    this.began();
    const t = this.cur!;
    this.settle(t.id, 'turn.failed');
    this.append('turn.failed', { error: { code: 'model_unavailable', message: reason }, text: null }, t.id);
    this.closeTurn();
  }

  /** The api gave up waiting for the harness to stop (10 s): the turn ends now, `forced`. */
  forceCancel(): boolean {
    const t = this.cur;
    if (!t) return false;
    this.settle(t.id, 'turn.cancelled');
    this.append('turn.cancelled', { reason: this.cancelling ?? 'interrupted', forced: true, input: null, text: said(t) }, t.id);
    this.closeTurn();
    return true;
  }

  private closeTurn() {
    if (this.cur) this.personFiles.ended(this.cur.id); // not taken: its Slack files stay links
    this.cur = this.cancelling = undefined;
    this.steers = []; // not taken before the turn ended: the harness starts the next turn with them
    this.preparing.clear();
    this.unmarking.clear(); // a turn ended without the harness owes nothing more
    if (!this.next) this.setStatus(this.asks.openIds().length ? 'waiting' : 'idle');
    queueMicrotask(() => this.h.idle());
  }

  /** Every call the turn left open fails, settled by its ending. */
  private settle(turnId: string, ending: string) {
    for (const c of [...this.calls.values()]) {
      if (c.turnId !== turnId || (c.subagentId && this.subagents.get(c.subagentId)?.background)) continue;
      this.forget(c);
      this.append('tool.failed', { ...this.callData(c), message: 'the turn ended before the call did', messageTruncated: false, settledBy: ending }, turnId);
    }
  }

  private failure(detail: string, t: OpenTurn): TurnError {
    if (detail === 'crashed') return { code: 'runtime_failed', message: 'the agent process ended during the turn' };
    const e = t.error;
    const message = e?.message ?? `the turn ended: ${detail}`;
    if (t.context) return { code: 'context_too_long', message };
    if (e?.kind === 'network') return { code: 'model_stream_failed', message };
    if (e?.kind === 'model') return { code: /not.?found|unavailable|overloaded/i.test(`${e.code} ${e.message}`) ? 'model_unavailable' : 'model_rejected', message };
    if (e?.kind === 'auth') return { code: 'model_rejected', message };
    return { code: 'agent_failed', message };
  }

  event(e: HarnessEvent) {
    try {
      this.record(e);
    } catch (err) {
      log.error('tap', err);
    }
  }

  /** The log's id of the harness's open text or thinking block `id`, minted at its first sight. */
  private blockIdOf(kind: 'text' | 'thinking', id: string): string {
    const k = `${kind}:${id}`;
    let blockId = this.blockIds.get(k);
    if (!blockId) this.blockIds.set(k, (blockId = mintId('ev')));
    return blockId;
  }

  textItem(id: string): string {
    return this.blockIdOf('text', id);
  }

  /** What a text block shows of `delta` as it streams: what could still be a SILENT waits for `rest`. */
  private streamed(id: string, delta: string): string {
    let block = this.unmarking.get(id);
    if (!block) this.unmarking.set(id, (block = new Unmarking()));
    return block.push(delta);
  }

  /** What text block `id` held back, given up at its end or its turn's: its deltas add up to its `message.completed`. */
  private rest(id: string, turnId: string | null) {
    const text = this.unmarking.get(id)?.push('', true);
    this.unmarking.delete(id);
    if (text) this.log.delta({ type: 'message.delta', turnId, data: { blockId: this.blockIdOf('text', id), parentCallId: null, text } });
  }

  private callData(c: Call) {
    return { subagentId: c.subagentId, toolName: c.toolName, callId: c.callId, parentCallId: c.parentCallId, title: c.title };
  }

  private record(e: HarnessEvent) {
    // Where Session's output() begins a turn, so does the tap (before Session's own beginTurn runs).
    if ((e.t === 'request' && e.phase !== 'start') || e.t === 'block' || (e.t === 'live' && !e.rest) || e.t === 'message') this.began();
    const t = this.cur;
    const turnId = t?.id ?? null;
    switch (e.t) {
      case 'request':
        if (e.usage) this.usedTokens = count(e.usage.input + (e.usage.cacheRead ?? 0) + (e.usage.cacheWrite ?? 0));
        if (e.phase === 'first_token') {
          this.compacting = undefined; // the next request: one that failed is over too
          if (t) {
            t.firstTokenMs ??= count(this.now() - t.started);
            this.log.delta({ type: 'model.responding', turnId, data: { contextTokens: e.usage ? this.usedTokens : null } });
          }
        }
        // Claude Code says nothing when it takes a steer in (/tmp/build084/claude-steer-signal-noreplay.ndjson): its next request carries it.
        if (e.phase === 'start' && t) for (const s of this.steers.splice(0)) this.append('turn.steered', { messageSeq: s.seq }, t.id, s.actor);
        if (e.phase === 'start' && t) this.personFiles.steeredInto(t.id);
        return;
      case 'block':
        if (e.kind === 'tool' && e.phase === 'start' && e.name) this.preparing.start(e.id, e.name);
        if (e.kind !== 'text' && e.kind !== 'thinking') return;
        if (e.phase === 'start') {
          this.blockIds.delete(`${e.kind}:${e.id}`);
          if (e.kind === 'text') this.unmarking.delete(e.id);
          if (e.kind === 'thinking') {
            const blockId = this.blockIdOf(e.kind, e.id);
            this.blocks.set(blockId, this.now());
            this.log.delta({ type: 'reasoning.started', turnId, data: { blockId, parentCallId: null } });
          }
        } else {
          if (e.kind === 'text') this.rest(e.id, turnId);
          this.lastBlock[e.kind] = this.blockIdOf(e.kind, e.id);
          this.blockIds.delete(`${e.kind}:${e.id}`);
        }
        return;
      case 'live': {
        if (e.rest && !t) return; // its turn was ended without the harness (forceCancel)
        const text = e.kind === 'text' ? this.streamed(e.id, e.delta) : e.delta;
        if (!text) return;
        return this.log.delta({ type: e.kind === 'text' ? 'message.delta' : 'reasoning.delta', turnId, data: { blockId: this.blockIdOf(e.kind, e.id), parentCallId: null, text }, ...(e.at !== undefined ? { at: e.at } : {}) });
      }
      case 'tool_input':
        return this.preparing.input(e.id, e.delta);
      case 'text': {
        const blockId = this.lastBlock.text ?? mintId('ev');
        this.lastBlock.text = undefined;
        const text = unmarked(e.delta);
        if (!t || !text) return;
        t.texts.push(text);
        this.append('message.completed', { blockId, parentCallId: null, text }, turnId);
        this.personFiles.taken(t.id);
        return;
      }
      case 'thinking': {
        const id = this.lastBlock.thinking ?? mintId('ev');
        this.lastBlock.thinking = undefined;
        if (!t) return;
        const at = this.blocks.get(id);
        this.blocks.delete(id);
        this.append('reasoning.completed', { blockId: id, parentCallId: null, text: e.delta, redacted: !e.delta, durationMs: at === undefined ? null : count(this.now() - at) }, turnId);
        return;
      }
      case 'tool': {
        this.preparing.end(e.id);
        const subagentId = this.subagents.ofCall(e.parent);
        const owner = subagentId ? this.subagents.get(subagentId)?.turnId : turnId;
        if (!owner) return;
        // A subagent's calls never report results: the one before ends when the next starts.
        if (e.parent) for (const c of this.calls.values()) if (c.parentCallId === e.parent) this.completed(c, null);
        const c: Call = { toolName: e.name, callId: e.id, parentCallId: e.parent ?? null, subagentId, title: toolTitle(e.name, e.input, this.h.cwd()), started: this.now(), turnId: owner };
        this.calls.set(e.id, c);
        const input = clip(e.input);
        this.anchors.started(c.callId, owner, this.append('tool.started', { ...this.callData(c), input: input.value, inputTruncated: input.truncated }, owner));
        this.personFiles.taken(owner);
        return;
      }
      case 'tool_result': {
        const c = this.calls.get(e.id);
        if (!c) return;
        if (e.ok) return this.completed(c, e.output);
        this.forget(c);
        this.append('tool.failed', { ...this.callData(c), message: e.output.slice(0, TOOL_JSON_MAX), messageTruncated: e.output.length > TOOL_JSON_MAX, settledBy: null }, c.turnId);
        return;
      }
      case 'task':
        // Its open calls complete before the subagent ends.
        if (e.state !== 'started' && e.state !== 'progress') {
          const sa = [...this.calls.values()].find((c) => c.subagentId && this.subagents.taskOf(c.subagentId) === e.id);
          if (sa) for (const c of [...this.calls.values()]) if (c.subagentId === sa.subagentId) this.completed(c, null);
        }
        this.subagents.onTask(e);
        return;
      case 'limit':
        if (e.kind === 'context' && t) t.context = true;
        if (e.kind === 'credits' && t) t.credits = true;
        if (e.kind === 'rate')
          this.append('model.rate_limited', { model: this.h.settings().model, retryAfterMs: e.resetAt ? count(e.resetAt - this.now()) : null, attempt: ++this.rateAttempt }, turnId);
        return;
      case 'error':
        if (t) t.error = e;
        return;
      case 'compaction':
        if (e.phase === 'start') this.log.delta({ type: 'session.compacting', turnId, data: {} });
        if (e.phase === 'start' && t && this.compacting !== t.id) {
          this.compacting = t.id;
          this.append('session.compaction_started', {}, t.id);
        }
        if (e.phase === 'end') this.compacting = undefined;
        if (e.phase === 'end') this.append('session.compacted', { beforeTokens: e.before ?? null, afterTokens: null, auto: e.trigger !== 'manual' }, turnId);
        return;
      case 'turn_ended': {
        this.rateAttempt = 0;
        if (!t) return;
        const u = e.usage;
        const total = e.costTotalUsd;
        const cost = total === undefined ? null : total >= this.costTotal ? total - this.costTotal : total;
        if (total !== undefined) this.costTotal = total;
        this.append('usage.recorded', {
          model: this.h.settings().model,
          inputTokens: count(u?.input),
          outputTokens: count(u?.output),
          reasoningTokens: 0,
          cachedTokens: count(u?.cacheRead),
          cacheWriteTokens: count(u?.cacheWrite),
          costUsd: cost === null ? null : String(Number(cost.toFixed(6))),
          firstTokenMs: t.firstTokenMs,
          durationMs: e.apiMs === undefined ? null : count(e.apiMs),
          usedTokens: this.usedTokens,
          windowTokens: null,
        }, t.id);
        return;
      }
    }
  }

  private forget(c: Call) {
    this.calls.delete(c.callId);
    this.anchors.settled(c.callId);
  }

  private completed(c: Call, output: string | null) {
    this.forget(c);
    const out = clip(output);
    this.append('tool.completed', { ...this.callData(c), output: out.value, outputTruncated: out.truncated, fileChanges: null, durationMs: count(this.now() - c.started) }, c.turnId);
  }
}
