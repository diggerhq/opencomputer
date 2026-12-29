// Claude Code behind the seam (../types.ts): one Agent SDK query per harness,
// its messages translated to records (translate.ts), its controls as effects.
// A spare runner's parked process (work 069) and the fork compaction
// (shadow.ts) are Claude's own and stay in this folder.
//
// Invariants:
// - the process lives exactly as long as its scope: the scope's one
//   finalizer closes the query, and nothing else here does;
// - a harness and its hooks share one Translator, so what a hook reports
//   (the compaction summary) is a record in the same stream, in order;
// - Calvin's modes and efforts are Claude Code's names (protocol.ts), which
//   the assertions below keep true; Codex's `ultra` reaches Claude Code as `max`.

import type { EffortLevel as SdkEffort, PermissionMode as SdkMode, Query, SDKUserMessage, SpareProcess } from '@anthropic-ai/claude-agent-sdk';
import { randomUUID } from 'node:crypto';
import { Effect, Scope, Stream } from 'effect';
import { log } from '../../../log.js';
import { userContent } from '../../attachments.js';
import { ACTOR_PROMPT, actorWork } from '../../actor.js';
import { CONNECTORS, type ConnectorsLink } from '../../connectors.js';
import { ensureSkills } from '../../skills.js';
import { calvinServer } from './mcp.js';
import {
  type Admission,
  type CalvinTools,
  type Capabilities,
  type CompactorHost,
  type Effort,
  type Gate,
  type Harness,
  type HarnessEvent,
  HarnessFailed,
  type HarnessKind,
  type Input,
  type Mode,
  type ModelInfo,
  type Running,
  type Speed,
  type StartSpec,
} from '../types.js';
import { claudeGate } from './gate.js';
import type { DocTurn } from '../../doc-turn.js';
import { harnessHooks, onlyTools } from './hooks.js';
import { Inbox } from './inbox.js';
import { type ClaimSpec, claimHarness, type HarnessSpec, prewarmHarness, startHarness } from './process.js';
import { ShadowCompaction, type ShadowHost } from './shadow.js';
import { Translator } from './translate.js';

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Assert<T extends true> = T;
export type ModesAreClaudes = Assert<Same<Mode, SdkMode>>;
export type EffortsAreClaudes = Assert<Same<Exclude<Effort, 'ultra'>, SdkEffort>>;
/** Calvin's effort as Claude Code's: `ultra` (Codex's) is Claude's `max`. */
const claudeEffort = (e: Effort): SdkEffort => (e === 'ultra' ? 'max' : e);

export const CLAUDE_CAPS: Capabilities = {
  prewarm: true,
  steer: true,
  compact: true,
  subagents: true,
  stopTask: true,
  thinking: true,
  effort: ['low', 'medium', 'high', 'xhigh', 'max'],
  modes: ['default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions'],
  costUsd: true,
  hooks: true,
};

const asError = (e: unknown) => e as Error;
const RELIST_MS = 5000;

class ClaudeHarness implements Harness {
  readonly id = 'claude' as const;
  readonly caps = CLAUDE_CAPS;
  readonly events: Stream.Stream<HarnessEvent, HarnessFailed>;
  readonly ready: Effect.Effect<void, HarnessFailed>;
  readonly interrupt: Effect.Effect<void>;
  readonly models: Effect.Effect<ModelInfo[], Error>;
  /** Each steer's uuid in Claude Code's queue, by its message id: what `withdraw` names. */
  private steerUuids = new Map<string, string>();
  /** The model may still be told of a tool that was replaced or is gone (`refreshTools`). */
  private outdated = false;

  constructor(
    private q: Query,
    private inbox: Inbox,
    private t: Translator,
    private link?: ConnectorsLink,
  ) {
    this.events = Stream.fromAsyncIterable(q, (e) => new HarnessFailed({ reason: 'exit', message: (e as Error)?.message ?? String(e) })).pipe(
      Stream.map((m) => t.translate(m)),
      Stream.flattenIterable,
    );
    this.ready = Effect.tryPromise({
      try: () => q.initializationResult(),
      catch: (e) => new HarnessFailed({ reason: 'exit', message: (e as Error)?.message ?? String(e) }),
    }).pipe(Effect.asVoid);
    this.interrupt = Effect.promise(() => q.interrupt().catch((e) => log.warn('interrupt', e)));
    this.models = Effect.tryPromise({ try: () => q.supportedModels(), catch: asError }).pipe(
      Effect.map((ms) => ms.map((m) => ({ id: m.value, label: m.displayName }))),
    );
  }

  get background() {
    return this.t.background;
  }

  /**
   * New tools reach the model once Claude Code lists again, in the same process. One that was replaced or is gone does
   * not leave what the model was told (tried on 2.1.356), so that takes a fresh process; not while work it started in
   * the background would end with it, which goes on with the new list meanwhile.
   */
  async refreshTools() {
    if (!this.link) return true;
    const drift = await this.link.drift();
    if (drift === 'changed') this.outdated = true;
    if (this.outdated && !this.background) return false;
    if (drift === 'none') return true;
    this.link.relist();
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise((_, no) => (timer = setTimeout(() => no(new Error('no answer in time')), RELIST_MS)));
    await Promise.race([this.q.reconnectMcpServer(CONNECTORS), late]).catch((e) => log.warn('connectors: not listed again:', e?.message ?? e));
    clearTimeout(timer);
    return true;
  }

  send(input: Input, how: Admission, id?: string): Effect.Effect<void> {
    return Effect.sync(() => {
      const uuid = how === 'steer' && id ? randomUUID() : undefined;
      if (uuid) this.steerUuids.set(id!, uuid);
      if (this.steerUuids.size > 256) this.steerUuids.delete(this.steerUuids.keys().next().value!); // read long ago
      this.inbox.push({
        type: 'user',
        message: { role: 'user', content: userContent(input.text, input.attachments) },
        parent_tool_use_id: null,
        // A steer lands at the next tool boundary, like Claude Code's queue.
        ...(how === 'steer' ? { priority: 'next' as const } : {}),
        ...(uuid ? { uuid } : {}),
      } as SDKUserMessage);
    });
  }

  // Claude Code drops a queued message by uuid (`cancel_async_message`), answering false once it
  // has been read. The SDK has the method but does not type it (0.3.356).
  withdraw(id: string): Effect.Effect<boolean> {
    const uuid = this.steerUuids.get(id);
    if (!uuid) return Effect.succeed(false);
    this.steerUuids.delete(id);
    const q = this.q as Query & { cancelAsyncMessage?(uuid: string): Promise<boolean> };
    if (typeof q.cancelAsyncMessage !== 'function') return Effect.succeed(false);
    return Effect.promise(() =>
      q.cancelAsyncMessage!(uuid).then(
        (gone) => gone === true,
        (e) => (log.warn('withdraw steer', e), false),
      ),
    );
  }

  setModel(model: string) {
    return Effect.tryPromise({ try: () => this.q.setModel(model), catch: asError });
  }

  setMode(mode: Mode) {
    return Effect.tryPromise({ try: () => this.q.setPermissionMode(mode), catch: asError });
  }

  setEffort(effort: Effort) {
    return Effect.tryPromise({ try: () => this.q.applyFlagSettings({ effortLevel: claudeEffort(effort) }), catch: asError });
  }

  setSpeed(speed: Speed) {
    return Effect.tryPromise({ try: () => this.q.applyFlagSettings({ fastMode: speed !== 'standard' }), catch: asError });
  }

  stopTask(id: string) {
    return Effect.tryPromise({ try: () => this.q.stopTask(id), catch: asError });
  }
}

/** `q` as a running harness: closing its scope closes the query. */
function running(q: Query, inbox: Inbox, t: Translator, link?: ConnectorsLink): Running {
  const scope = Effect.runSync(Scope.make());
  Effect.runSync(Scope.addFinalizer(scope, Effect.sync(() => q.close())));
  return { harness: new ClaudeHarness(q, inbox, t, link), scope };
}

/** What a turn that is about to end is asked (page.ts); read then, as a spare has no session yet. */
const reminder = (tools: CalvinTools) => (last?: string) => tools.remind(last);

/** The connectors' address for a harness of `spec`: none for a person's actor, which has Calvin's tools only (../../actor.ts). */
const linkFor = (spec: StartSpec) => (actorWork(spec.tools.hooks) ? undefined : spec.connectors?.());

/** The process options for `spec`, with the hooks reporting through `t`. */
function processSpec(spec: StartSpec, t: Translator, link?: ConnectorsLink): HarnessSpec {
  const actor = actorWork(spec.tools.hooks) !== undefined;
  if (!actor) ensureSkills(spec.cwd); // project skills must be on disk before the harness scans them
  return {
    ...(actor && { only: ACTOR_PROMPT }),
    cwd: spec.cwd,
    sdkSessionId: spec.resume,
    mode: spec.mode,
    model: spec.model,
    effort: claudeEffort(spec.effort),
    fast: spec.speed !== 'standard',
    canUseTool: claudeGate(spec.gate),
    calvin: calvinServer(spec.tools),
    connectors: link?.url,
    hooks: harnessHooks((chars) => t.summarized(chars), reminder(spec.tools)),
  };
}

/**
 * The tools and hooks of a fork that may only write the Doc; nothing is asked at its end. Claude Code's own tools are
 * refused in the hook alone, whatever the mode: a list without them would cost the fork its prompt cache.
 */
function limited(tools: CalvinTools, only: DocTurn): Pick<HarnessSpec, 'calvin' | 'hooks'> {
  return { calvin: calvinServer(tools, only.limit), hooks: { PreToolUse: [onlyTools(only)] } };
}

/** The fork compaction's view of a session: forks start with the session's options and are adopted as running harnesses. */
function shadowHost(host: CompactorHost): ShadowHost {
  const forks = new WeakMap<Query, { t: Translator; link?: ConnectorsLink }>();
  /** The harness a renewal's new conversation started in. */
  let anewIn: { run: Running; t: Translator } | undefined;
  return {
    get info() {
      return host.info;
    },
    get isBusy() {
      return host.isBusy;
    },
    get openPrompt() {
      return host.openPrompt;
    },
    get background() {
      return host.run?.harness.background ?? false;
    },
    get startedAt() {
      return anewIn && host.run === anewIn.run ? anewIn.t.startedAt : undefined;
    },
    get hooks() {
      return host.hooks;
    },
    harness(inbox, extra, only) {
      const t = new Translator();
      const from = host.spec();
      const link = linkFor(from);
      const spec = processSpec(from, t, link);
      const q = startHarness(inbox, { ...spec, ...(only ? limited(from.tools, only) : {}), ...extra });
      forks.set(q, { t, link });
      return q;
    },
    adopt: (q, inbox, id, ctx, anew) => {
      const { t, link } = forks.get(q) ?? { t: new Translator() };
      t.dropHeld();
      const run = running(q, inbox, t, link);
      anewIn = anew ? { run, t } : undefined;
      host.adopt(run, id, ctx, anew);
    },
    setStatus: (s) => host.setStatus(s),
  };
}

export const claude: HarnessKind = {
  id: 'claude',
  caps: CLAUDE_CAPS,
  start(spec) {
    const t = new Translator();
    const inbox = new Inbox();
    const link = linkFor(spec);
    return running(startHarness(inbox, processSpec(spec, t, link)), inbox, t, link);
  },
  compactor: (host) => new ShadowCompaction(shadowHost(host)),
};

/**
 * A spare runner's Claude Code (work 069): parked with what a session's would
 * start with, every per-session part reaching the session late-bound through
 * `late`, then claimed as that session's harness.
 */
export function claudeSpare(late: { gate: Gate; tools: CalvinTools; connectors(): ConnectorsLink }) {
  const t = new Translator();
  let link: ConnectorsLink | undefined;
  return {
    prewarm: () => {
      link = late.connectors();
      return prewarmHarness({
        canUseTool: claudeGate(late.gate),
        calvin: calvinServer(late.tools),
        connectors: link.url,
        hooks: harnessHooks((chars) => t.summarized(chars), reminder(late.tools)),
      });
    },
    /** The parked process as the session's harness; `p.claimed` says whether it took. */
    claim(p: SpareProcess, c: Omit<ClaimSpec, 'effort' | 'fast'> & { effort: Effort; speed: Speed }): Running {
      const inbox = new Inbox();
      const { speed, ...rest } = c;
      return running(claimHarness(p, inbox, { ...rest, effort: claudeEffort(c.effort), fast: speed !== 'standard' }), inbox, t, link);
    },
  };
}
